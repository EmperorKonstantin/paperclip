import { readProcessStartedAt } from "./hot-restart.js";
import { readLeaseReleaseDeferral } from "./environment-lease-release-deferral.js";
import { runUsedConversationAdapter } from "./conversation-continuation.js";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { environmentLeases, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { hasNativeLocalProcessStop } from "./native-local-process-stop.js";
import { hasRemoteTerminationReceipt } from "./remote-execution-termination.js";
import { isCancelledNativeStartup } from "./cancelled-native-startup.js";

/** Cancellation changes admission. Process and lease evidence controls cleanup. */
export async function agentExecutionsHaveStopped(db: Db, agentIds: string[]) {
  return (await agentExecutionStopBlocker(db, agentIds)) === null;
}

export async function agentExecutionStopBlocker(db: Db, agentIds: string[]): Promise<string | null> {
  if (!agentIds.length) return null;
  const runs = await db.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    status: heartbeatRuns.status, startedAt: heartbeatRuns.startedAt, runtimeMode: heartbeatRuns.runtimeMode,
    processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt, controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt,
  }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const runIds = db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(inArray(heartbeatRuns.agentId, agentIds));
  const leases = await db.select({
    id: environmentLeases.id, companyId: environmentLeases.companyId, heartbeatRunId: environmentLeases.heartbeatRunId,
    provider: environmentLeases.provider, providerLeaseId: environmentLeases.providerLeaseId,
    status: environmentLeases.status, releasedAt: environmentLeases.releasedAt, cleanupStatus: environmentLeases.cleanupStatus,
    metadata: sql<Record<string, unknown>>`jsonb_build_object(
      'releaseDeferral', ${environmentLeases.metadata}->'releaseDeferral',
      'remoteExecutionTermination', ${environmentLeases.metadata}->'remoteExecutionTermination')`,
  }).from(environmentLeases).where(or(
    inArray(environmentLeases.heartbeatRunId, runIds),
    inArray(sql`${environmentLeases.metadata}->>'agentId'`, agentIds),
  ));
  const deferred = leases.find(lease => lease.status === "active" && readLeaseReleaseDeferral(lease.metadata));
  if (deferred) return `environment_lease_release_deferred:${readLeaseReleaseDeferral(deferred.metadata)!.reason}`;
  if (leases.some(lease => (!lease.releasedAt && !(lease.status === "retained" && lease.cleanupStatus === "success")) || lease.status === "pending_cleanup" || lease.cleanupStatus === "failed")) return "environment_lease_unreleased";
  const coordinators = await db.select().from(nativeRunFinalizations)
    .where(and(inArray(nativeRunFinalizations.runId, runIds), sql`${nativeRunFinalizations.leaseOwner} is not null`));
  const now = new Date();
  const abandoned = coordinators.filter(row => row.leaseOwner);
  if (abandoned.some(row => !row.leaseExpiresAt || row.leaseExpiresAt > now || row.resultId ||
      runs.find(run => run.id === row.runId)?.status !== "cancelled")) return "native_finalization_owned";
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  for (const coordinator of abandoned) {
    if (!coordinator.controllerPid || absent(coordinator.controllerPid)) continue;
    const observed = await readProcessStartedAt(coordinator.controllerPid).catch(() => null);
    if (!observed || !coordinator.controllerProcessStartedAt ||
        new Date(observed).getTime() === coordinator.controllerProcessStartedAt.getTime()) return "native_controller_alive";
  }
  const leasesByRun = new Map<string, typeof leases>();
  for (const lease of leases) {
    const id = lease.heartbeatRunId;
    if (!id) continue;
    const entries = leasesByRun.get(id);
    if (entries) entries.push(lease);
    else leasesByRun.set(id, [lease]);
  }
  let historicalHold = false;
  for (const run of runs) {
    if (!["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(run.status)) return "run_not_terminal";
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt > new Date()) return "run_controller_lease_held";
    const runLeases = leasesByRun.get(run.id) ?? [];
    if (runLeases.some(lease => lease.provider && lease.provider !== "local")) {
      if (run.status === "cancelled" && !runLeases.every(hasRemoteTerminationReceipt)) return "remote_stop_unconfirmed";
      continue;
    }
    let processAlive = Boolean(run.processPid && !absent(run.processPid));
    let groupAlive = Boolean(run.processGroupId && !absent(-run.processGroupId));
    if (processAlive && run.processStartedAt) {
      const observed = await readProcessStartedAt(run.processPid!).catch(() => null);
      if (observed && new Date(observed).getTime() !== run.processStartedAt.getTime()) {
        processAlive = false;
        if (run.processGroupId === run.processPid) groupAlive = false;
      }
    }
    if (processAlive || groupAlive) return "run_process_alive";
    if (run.status !== "cancelled" || !run.startedAt || run.processPid || run.processGroupId) continue;
    if (run.runtimeMode === "native" && await hasNativeLocalProcessStop(db, run.companyId, run.id)) continue;
    // Only these exceptional cancellations require the full historical proof.
    // Recheck the identity and process guards and hold one payload at a time.
    const [proof] = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId),
      eq(heartbeatRuns.status, "cancelled"), isNull(heartbeatRuns.processPid), isNull(heartbeatRuns.processGroupId),
    ));
    if (!proof || proof.runtimeMode !== run.runtimeMode || !proof.startedAt ||
        (proof.controllerLeaseExpiresAt && proof.controllerLeaseExpiresAt > new Date())) return "run_not_terminal";
    if (proof.runtimeMode === "legacy" &&
        ((proof.resultJson?.executionCancellation as Record<string, unknown> | undefined)?.state === "acknowledged" ||
        (proof.executionStage === "settled" && !await runUsedConversationAdapter(db, proof)))) continue;
    const [coordinator] = await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, proof.id));
    if (!await isCancelledNativeStartup(db, proof, coordinator)) {
      // An already settled legacy conversation with no outstanding Stop request
      // cannot acquire proof by waiting for a lease or a process to expire.
      // Finish checking the other runs first. Any live obligation wins.
      if (proof.runtimeMode === "legacy" && proof.executionStage === "settled" && proof.finishedAt
        && !proof.controllerLeaseExpiresAt && !proof.resultJson?.executionCancellation
        && !coordinator && !abandoned.length) {
        historicalHold = true;
        continue;
      }
      return proof.runtimeMode === "native" ? "native_stop_unproven" : "legacy_stop_unproven";
    }
  }
  if (historicalHold) return "legacy_settled_stop_unproven";
  // Release an expired owner only after its cancelled execution has stop proof.
  for (const coordinator of abandoned) {
    const [cleared] = await db.update(nativeRunFinalizations).set({ leaseOwner: null, leaseExpiresAt: null, updatedAt: now })
      .where(and(eq(nativeRunFinalizations.runId, coordinator.runId),
        eq(nativeRunFinalizations.leaseOwner, coordinator.leaseOwner!),
        sql`date_trunc('milliseconds', ${nativeRunFinalizations.leaseExpiresAt}) = ${coordinator.leaseExpiresAt!.toISOString()}::timestamptz`,
        eq(nativeRunFinalizations.controllerGeneration, coordinator.controllerGeneration),
        eq(nativeRunFinalizations.phase, coordinator.phase), isNull(nativeRunFinalizations.resultId)))
      .returning({ runId: nativeRunFinalizations.runId });
    if (!cleared) return "native_finalization_release_raced";
  }
  return null;
}
