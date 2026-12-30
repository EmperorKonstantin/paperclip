import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { agentWakeupRequests, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, exists, inArray, ne, or, sql } from "drizzle-orm";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";

export function manualWorkerProfile(env = process.env) {
  if (!env.PAPERCLIP_UNTZR_WORKER_PROFILE) return false;
  if (env.PAPERCLIP_UNTZR_WORKER_PROFILE !== "e2-standard-2-v1"
    || env.PAPERCLIP_UNTZR_WORKER_SLOTS !== "1"
    || env.PAPERCLIP_UNTZR_WORKER_MEMORY_MIB !== "3584"
    || env.PAPERCLIP_UNTZR_MIN_AVAILABLE_MIB !== "1536"
    || env.PAPERCLIP_UNTZR_WORKER_TEST_THREADS !== "1") {
    throw new Error("Incomplete or unsupported Untzr worker profile");
  }
  return true;
}

// Only admission requires a free slot. A busy worker surviving restart
// must not prevent the controller from starting its recovery services.
async function verifyHostCapacity() {
  await promisify(execFile)("/usr/bin/python3",
    ["-I", "-S", "/usr/local/lib/untzr-worker.py", "--capacity"], { timeout: 5500 });
}

export async function verifyWorkerBoundary() {
  // Verify isolation using the real launcher independently of admission.
  // It exits before exec unless the host confirms the worker limits.
  const { stdout } = await promisify(execFile)("/usr/bin/python3",
    ["-I", "-S", "/usr/local/lib/untzr-worker.py", "--verify"], { timeout: 11000 });
  return boundaryVerified(stdout);
}

export function boundaryVerified(output: string) {
  if (output === "busy\n") return false;
  if (output !== "verified\n") throw new Error("Missing worker isolation proof");
  return true;
}

// Only an occupied startup needs another probe. Never overlap probes or
// let a failed verification promote the controller to rollout readiness.
export function workerBoundaryHealth(verified: boolean, onError: (error: unknown) => void,
  probe = verifyWorkerBoundary) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const health = {
    profile: "e2-standard-2-v1", isolation: verified ? "enforced" : "pending", recovery: "armed", scheduler: "manual",
  };
  function schedule() {
    timer = setTimeout(async () => {
      try {
        if (await probe()) {
          if (!stopped) health.isolation = "enforced";
          return;
        }
      } catch (error) {
        onError(error);
      }
      if (!stopped) schedule();
    }, 30_000);
    timer.unref();
  }
  if (!verified) schedule();
  return { health, stop() { stopped = true; clearTimeout(timer); } };
}

export function workerWait(run: { status: string; runnerProfileJson: Record<string, unknown> | null }) {
  const at = run.runnerProfileJson?.capacityRetryAt;
  return run.status === "queued" && typeof at === "string" && Number.isFinite(Date.parse(at))
    ? { queueReason: "worker_capacity" as const, capacityRetryAt: at } : {};
}

const localAdapters = ["process", "paperclip_runner", "cursor", "claude_local", "codex_local", "gemini_local",
  "grok_local", "hermes_local", "kimi_local", "opencode_local", "pi_local"];

type Scope = { companyId: string; id: string };
type Entry = Scope & { agentId: string; dueAt: number; queuedAt: number };
const retryAt = sql<string>`${heartbeatRuns.runnerProfileJson}->>'capacityRetryAt'`;

// Inside Docker's private cgroup namespace the root is the controller leaf.
// The host helper verifies the shared 6144 MiB parent. Allow a full worker
// plus 512 MiB controller growth, discounting only reclaimable inactive file.
export async function workerHeadroom(read = (path: string) => readFile(path, "utf8"),
  probe = verifyHostCapacity) {
  try {
    const [memory, current, stats, limit] = await Promise.all([
      read("/proc/meminfo"), read("/sys/fs/cgroup/memory.current"),
      read("/sys/fs/cgroup/memory.stat"), read("/sys/fs/cgroup/memory.max"),
    ]);
    const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(memory)?.[1]);
    const inactive = Number(/^inactive_file (\d+)$/m.exec(stats)?.[1]);
    const used = Number(current.trim());
    if (!(Number(limit.trim()) === 6144 * 2 ** 20 && used > 0 && inactive <= used
      && used - inactive <= 2048 * 2 ** 20 && available >= (3584 + 1536) * 1024)) return false;
    // The host sees all siblings and descendants, including cancelled work
    // still shutting down outside Docker's private cgroup namespace.
    await probe();
    return true;
  } catch {
    return false;
  }
}

// The slot is shared by controllers on this single-host installation. Never
// return another company's run identity or derive authority from its metadata.
export async function admitWorker(tx: Pick<Db, "select" | "update" | "execute">, run: Scope & { agentId: string },
  adapterType: string, hasHeadroom = workerHeadroom) {
  if (!manualWorkerProfile() || !localAdapters.includes(adapterType)) return true;
  const daemon = process.env.PAPERCLIP_UNTZR_DAEMON_AGENT_ID;
  if (adapterType === "process" && daemon && daemon === run.agentId) return true;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('paperclip.worker.capacity'))`);
  // Running work keeps its dispatch identity even when the agent is edited.
  // Older rows with no recorded identity conservatively hold the slot.
  const dispatched = sql<string>`coalesce(${heartbeatRuns.runnerProfileJson}#>>'{adapterDispatch,adapterType}', '')`;
  const [busy] = await tx.select({ busy: sql`true` }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.status, "running"), inArray(dispatched, [...localAdapters, ""]),
      daemon ? or(ne(heartbeatRuns.agentId, daemon), ne(dispatched, "process")) : undefined)).limit(1);
  // An incoming claim cannot jump ahead of a waiting agent. Give each
  // deadline a bounded turn, so a paused agent cannot reserve the slot.
  const [waiting] = busy ? [] : await tx.select({ own: sql<boolean>`${heartbeatRuns.id} = ${run.id}::uuid` })
    .from(heartbeatRuns).where(and(eq(heartbeatRuns.status, "queued"),
      sql`${retryAt} >= ${new Date(Date.now() - 15_000).toISOString()}`))
    .orderBy(retryAt, heartbeatRuns.createdAt, heartbeatRuns.id).limit(1);
  if (!busy && (!waiting || waiting.own) && await hasHeadroom()) return true;
  const at = new Date(Date.now() + 30_000).toISOString();
  await tx.update(heartbeatRuns).set({
    runnerProfileJson: sql`coalesce(${heartbeatRuns.runnerProfileJson}, '{}'::jsonb)
      || jsonb_build_object('capacityRetryAt', ${at}::text)`,
  }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.status, "queued")));
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.workerCapacity, JSON.stringify({ companyId: run.companyId, id: run.id }));
  return false;
}

export function registerWorkerCapacity(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  dispatch: (agentId: string, runId: string) => Promise<unknown>, canRun: () => boolean) {
  async function load(scope?: Scope) {
    // A crash can fall between committing a Retry and its first dispatch.
    // Require the linked user receipt, never the context key alone.
    const committedRetry = exists(db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, heartbeatRuns.companyId), eq(agentWakeupRequests.agentId, heartbeatRuns.agentId),
      eq(agentWakeupRequests.runId, heartbeatRuns.id), eq(agentWakeupRequests.reason, "task_retry"),
      eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.status, "coalesced"),
      sql`${agentWakeupRequests.id}::text = ${heartbeatRuns.contextSnapshot}->>'taskRetryRequestId'`,
    )));
    const rows = await db.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, createdAt: heartbeatRuns.createdAt,
      agentId: heartbeatRuns.agentId, at: retryAt }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.status, "queued"), or(sql`${retryAt} is not null`, committedRetry),
      scope && eq(heartbeatRuns.companyId, scope.companyId), scope && eq(heartbeatRuns.id, scope.id),
    )).orderBy(heartbeatRuns.createdAt, heartbeatRuns.id);
    return rows.map(({ at, createdAt, ...row }) => ({ ...row, queuedAt: createdAt.getTime(), dueAt: at ? Date.parse(at) : 0 })).filter(row => Number.isFinite(row.dueAt));
  }
  return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.workerCapacity,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint),
    matches: (entry, scope) => !scope || (entry.companyId === scope.companyId && entry.id === scope.id),
    load,
    priority: entry => -entry.queuedAt,
    async check(entry) {
      const [current] = await load(entry);
      if (!current || current.dueAt > Date.now()) return current ?? null;
      await dispatch(current.agentId, current.id);
      const [remaining] = await load(entry);
      return remaining ? { ...remaining, dueAt: Math.max(Date.now() + 15_000, remaining.dueAt) } : null;
    },
  }, canRun);
}
