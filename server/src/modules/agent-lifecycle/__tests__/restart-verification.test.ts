import { randomUUID } from "node:crypto";
import { agents, companies, heartbeatRuns, createDb, type Db } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { createAgentLifecycle, configureAgentLifecycle, createAgentLifecycleEffects } from "../../../services/agent-lifecycle.js";
import { agentExecutionStopBlocker } from "../../../services/agent-execution-stop.js";
import { wakeStoppingAgentLifecycle } from "../../../services/environment-lease-release-deferral.js";
import { startAgentLifecycle } from "../index.js";
import { createLifecycleStore } from "../adapters/postgres.js";
import type { LifecycleAgent } from "../application/ports.js";
import { createOwnershipReportState, runOwnershipReconciliationPass } from "../../../services/recovery/ownership-invariant-report.js";
import {
  currentControllerProcessStamp,
  currentProcessSpaceHash,
  currentProcessStartedAtMs,
} from "../../../services/controller-process-identity.js";

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("harness verification across a control-plane restart", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  const workers: Array<{ stop(): Promise<void> }> = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-restart-verification-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, 90_000);
  afterAll(async () => { await database?.cleanup(); });
  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Restart verification", issuePrefix: `R${companyId.slice(0, 7)}` });
  });
  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.stop();
    await db.update(agents).set({ lifecycleState: "terminated", status: "terminated" }).where(eq(agents.companyId, companyId));
  });
  const current = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;

  it("keeps manual pauses closed without a timer until settled legacy execution has proof", async () => {
    const [agent] = await db.insert(agents).values({ companyId, name: "Held", adapterType: "process",
      lifecycleState: "ready", status: "idle" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id,
      runtimeMode: "legacy", status: "cancelled", executionStage: "settled",
      startedAt: new Date(1), finishedAt: new Date(2),
      resultJson: { conversationContinuation: "continue_conversation_v1" } }).returning();
    const check = vi.fn(async () => {
      const pending = await agentExecutionStopBlocker(db, [agent.id]);
      return pending ? { pending } : "complete" as const;
    });
    const start = () => {
      const worker = startAgentLifecycle(db, createAgentLifecycleEffects(),
        { requiredPluginIds: async () => [], runHost: check, runPlugin: async () => "complete" }, () => true);
      workers.push(worker);
      return worker;
    };
    const first = start();
    await createAgentLifecycle(db).pauseAgent(agent.id);
    await first.sweep();
    const held = await current(agent.id);
    expect(held).toMatchObject({ status: "paused", lifecycleState: "pausing", lifecycleHolds: ["manual"],
      lifecycleOperation: { waitingForSignal: true, pendingReason: "legacy_settled_stop_unproven" } });
    expect(held.lifecycleOperation?.retryAt).toBeUndefined();
    expect(await first.hasPending()).toBe(false);
    expect(first.nextRunAt()).toBeNull();
    await first.sweep();
    expect(check).toHaveBeenCalledOnce();
    await first.stop();
    workers.pop();
    const second = start();
    await second.sweep();
    expect(check).toHaveBeenCalledTimes(2);
    expect(await second.hasPending()).toBe(false);
    await expect(db.transaction(async tx => {
      await wakeStoppingAgentLifecycle(tx as unknown as Db, agent.id);
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await second.hasPending()).toBe(false);
    await db.transaction(async tx => {
      await wakeStoppingAgentLifecycle(tx as unknown as Db, agent.id);
      await tx.update(heartbeatRuns).set({ resultJson: { executionCancellation: { state: "acknowledged" } } })
        .where(eq(heartbeatRuns.id, run.id));
    });
    expect(await second.hasPending()).toBe(true);
    await second.sweep();
    expect(await current(agent.id)).toMatchObject({ lifecycleState: "paused", status: "paused", lifecycleHolds: ["manual"] });
    expect(check).toHaveBeenCalledTimes(3);
  });

  /** An agent whose verification a controller claimed and was running when the controller died. */
  async function verifyingHeldBy(holder: Record<string, unknown>) {
    const runHost = vi.fn(async (agent: LifecycleAgent) => agent.lifecycleState === "verifying" ? "pending" as const : "complete" as const);
    const before = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runHost, runPlugin: async () => "complete" as const });
    const agent = await createAgentLifecycle(db).requestHire(companyId, { name: "Verifier", adapterType: "process", adapterConfig: { command: "true" } });
    await before.process(agent.id);
    await before.stop();
    expect((await current(agent.id)).lifecycleState).toBe("verifying");
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'retryAt'` }).where(eq(agents.id, agent.id));
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    expect(await store.claim(agent.id, "verifier-before-restart", new Date())).not.toBeNull();
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} || ${JSON.stringify({ leaseHolder: holder })}::jsonb` })
      .where(eq(agents.id, agent.id));
    return agent.id;
  }

  /** The restarted process: one startup reconciliation pass, then its lifecycle sweep. */
  async function restart() {
    const verify = vi.fn(async (agent: LifecycleAgent) => { void agent; return "complete" as const; });
    const restarted = startAgentLifecycle(db, createAgentLifecycleEffects(),
      { requiredPluginIds: async () => [], runHost: verify, runPlugin: async () => "complete" as const }, () => true);
    workers.push(restarted);
    const startedAt = performance.now();
    await runOwnershipReconciliationPass(db, { state: createOwnershipReportState() });
    await restarted.sweep();
    return { verify, queuedMs: performance.now() - startedAt };
  }

  it("verifies again at once when the verifier's process is proven gone, not after the lease", async () => {
    const id = await verifyingHeldBy({ bootId: randomUUID(), pid: 2_000_000_001, hostHash: currentProcessSpaceHash(),
      processStartedAt: new Date(Date.now() - 60_000).toISOString() });
    const { verify, queuedMs } = await restart();
    expect(verify).toHaveBeenCalledOnce();
    // Runs gate on readiness; before this change they waited out the 120 s lease.
    expect((await current(id)).lifecycleState).toBe("ready");
    expect(queuedMs).toBeLessThan(10_000);
  });

  it("never takes over a verification whose process is alive", async () => {
    const id = await verifyingHeldBy({ ...currentControllerProcessStamp(), bootId: randomUUID(), pid: process.pid,
      processStartedAt: new Date((await currentProcessStartedAtMs())!).toISOString() });
    const before = await current(id);
    const { verify } = await restart();
    expect(verify).not.toHaveBeenCalled();
    const after = await current(id);
    expect(after.lifecycleState).toBe("verifying");
    expect(after.lifecycleOperation?.leaseOwner).toBe(before.lifecycleOperation?.leaseOwner);
  });

  it("stamps the claiming process on the lease and clears it with the lease", async () => {
    const id = await verifyingHeldBy(currentControllerProcessStamp() as unknown as Record<string, unknown>);
    const store = createLifecycleStore(db, createAgentLifecycleEffects());
    await db.update(agents).set({ lifecycleOperation: sql`${agents.lifecycleOperation} - 'leaseOwner' - 'leaseUntil' - 'leaseHolder'` })
      .where(eq(agents.id, id));
    const claimed = await store.claim(id, "owner", new Date());
    expect(claimed?.lifecycleOperation?.leaseHolder).toMatchObject({ pid: process.pid, bootId: currentControllerProcessStamp().bootId });
    expect(await store.defer(claimed!, "owner", null, new Date())).toBe(true);
    expect((await current(id)).lifecycleOperation).not.toHaveProperty("leaseHolder");
  });
});
