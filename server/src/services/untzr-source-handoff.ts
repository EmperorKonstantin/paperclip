import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { agents, executionWorkspaces, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { badRequest, conflict, forbidden } from "../errors.js";
import { getStorageService } from "../storage/index.js";
import { documentService } from "./documents.js";
import { issueService } from "./issues.js";
import { executeWorkspaceTool, readWorkspaceUploadFile } from "./native-runtime/runner-bridge-tools.js";
import { prepareUntzrProjectToolchains } from "./native-runtime/untzr-project-toolchains.js";
import { assertUntzrExecution, untzrExecutionSchema } from "./untzr-execution.js";

export const UNTZR_SOURCE_TOOL = "submit_untzr_source";
export const UNTZR_FINISH_TOOL = "finish_untzr_implementation";
export const UNTZR_STAGE_TOOL = "record_untzr_stage_result";
export const UNTZR_SOURCE_MAX_BYTES = 1024 * 1024;
export const untzrSourceToolSchema = z.object({ path: z.string().min(1).max(1000) }).strict();
export const untzrSourceToolDefinition = {
  name: UNTZR_SOURCE_TOOL,
  description: "Submit a binary full-index Git diff from the approved starting commit. Save the patch inside the assigned checkout, then pass its workspace-relative path. Call before marking the task done.",
  inputSchema: z.toJSONSchema(untzrSourceToolSchema),
};
export const untzrSourceReport = z.object({
  attachmentId: z.uuid(), startingCommit: z.string().regex(/^[a-f0-9]{40}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

const finishSchema = z.object({ revisionId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const untzrFinishToolDefinition = {
  name: UNTZR_FINISH_TOOL,
  description: "Finish the current completed implementation after submitting its signed patch and running its available project checks. For corrections, call record_untzr_stage_result in this run before finishing. Use the revision ID and SHA-256 from your source receipt. Report any checks delegated to the existing PR CI as pending there.",
  inputSchema: z.toJSONSchema(finishSchema),
};

const stageResultSchema = z.object({
  verdict: z.enum(["pass", "advisory", "changes_requested", "blocked"]),
  summary: z.string().trim().min(1).max(4000),
}).strict();
export const untzrStageToolDefinition = {
  name: UNTZR_STAGE_TOOL,
  description: "Record findings for the assigned Untzr review, QA or correction commit. This finishes an independent review stage. A correction must also submit and finish its signed source.",
  inputSchema: z.toJSONSchema(stageResultSchema),
};

type RunBinding = { companyId: string; issueId: string; agentId: string; runId: string };

async function authorizeUntzrCheckout(tx: Db, binding: RunBinding, lock: boolean) {
  const issueQuery = tx.select().from(issues).where(and(
    eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId),
  ));
  const [issue] = await (lock ? issueQuery.for("update") : issueQuery);
  const execution = untzrExecutionSchema.safeParse(issue?.untzrExecution);
  if (!issue || !execution.success || !execution.data.publication || !issue.executionWorkspaceId ||
      issue.executionPolicy?.untzrReportOnly || issue.workMode !== "standard" || !["todo", "in_progress"].includes(issue.status) ||
      issue.assigneeAgentId !== binding.agentId || issue.executionRunId !== binding.runId) {
    throw forbidden("Untzr source requires an active assignment with an approved repository checkout.");
  }
  const runQuery = tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
    eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "running"),
  ));
  const [run] = await (lock ? runQuery.for("update") : runQuery);
  if (!run || run.responsibleUserId !== execution.data.userId ||
      run.contextSnapshot?.executionWorkspaceId !== issue.executionWorkspaceId ||
      ![run.issueId, run.nativeIssueId, run.contextSnapshot?.issueId].includes(issue.id) ||
      [run.issueId, run.nativeIssueId, run.contextSnapshot?.issueId].some(id => id != null && id !== issue.id)) {
    throw forbidden("Untzr source is outside the authorized run and workspace.");
  }
  const [actor] = await tx.select().from(agents).where(and(
    eq(agents.id, binding.agentId), eq(agents.companyId, binding.companyId),
  ));
  if (!actor || ["paused", "terminated", "pending_approval", "error"].includes(actor.status)) throw forbidden("The assigned agent is unavailable.");
  await assertUntzrExecution(tx, execution.data, {
    companyId: issue.companyId, projectId: issue.projectId, workspaceId: issue.projectWorkspaceId,
    agentId: actor.id, adapter: actor.adapterType, config: actor.adapterConfig,
  });
  const [workspace] = await tx.select().from(executionWorkspaces).where(and(
    eq(executionWorkspaces.id, issue.executionWorkspaceId),
    eq(executionWorkspaces.companyId, issue.companyId),
    eq(executionWorkspaces.projectId, execution.data.projectId),
    eq(executionWorkspaces.projectWorkspaceId, execution.data.workspaceId),
    eq(executionWorkspaces.mode, "isolated_workspace"),
    eq(executionWorkspaces.strategyType, "git_worktree"),
    eq(executionWorkspaces.status, "active"),
    // Older managed worktrees persisted the generic local filesystem provider.
    inArray(executionWorkspaces.providerType, ["git_worktree", "local_fs"]),
  ));
  if (!workspace?.cwd) throw forbidden("The verified local checkout is unavailable.");
  return { issue, run, actor, cwd: workspace.cwd, publication: execution.data.publication };
}

const localCheckSchema = z.object({
  program: z.string().min(1).max(120), args: z.array(z.string().max(1000)).max(30),
  timeoutMs: z.number().int().min(1_000).max(120_000).default(120_000),
}).strict();
export const untzrLocalCheckToolDefinition = {
  name: "run_untzr_local_check",
  description: "Run a test which needs a web server on loopback, in a private network namespace. Install locked dependencies first. The test receives the authorized checkout and toolchain plus private loopback. It cannot reach the host or the internet.",
  inputSchema: z.toJSONSchema(localCheckSchema),
};

export async function runUntzrLocalCheck(db: Db, binding: RunBinding, arguments_: unknown) {
  const argumentsValue = localCheckSchema.parse(arguments_);
  const checkout = await authorizeUntzrCheckout(db, binding, false);
  const prepared = await prepareUntzrProjectToolchains({
    cwd: checkout.cwd, commit: checkout.publication.startingCommit,
    companyId: checkout.issue.companyId, projectId: checkout.issue.projectId!,
  });
  return executeWorkspaceTool(checkout.cwd, "workspace_run", argumentsValue, async () => {
    const current = await authorizeUntzrCheckout(db, binding, false);
    if (current.cwd !== checkout.cwd || current.publication.startingCommit !== checkout.publication.startingCommit) {
      throw forbidden("The approved test checkout changed.");
    }
  }, { environment: prepared.environment, readOnlyRoot: prepared.readOnlyRoot });
}

export async function completeAssignedIssue(tx: Db, issue: typeof issues.$inferSelect, binding: RunBinding) {
  const updated = await issueService(tx).update(issue.id, {
    status: "done", companyGuard: binding.companyId, actorAgentId: binding.agentId, actorRunId: binding.runId,
    expectedExecutionLock: { executionRunId: issue.executionRunId, checkoutRunId: issue.checkoutRunId },
  }, tx);
  if (updated?.status !== "done") throw conflict("Paperclip could not finish the current Untzr assignment.");
  return updated.status;
}

export async function recordUntzrStageResult(db: Db, binding: RunBinding, raw: unknown) {
  const result = stageResultSchema.parse(raw);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const { issue, publication } = await authorizeUntzrCheckout(tx, binding, true);
    if (!publication.predecessorIssueId || !publication.implementerAgentId) {
      throw forbidden("Untzr evidence requires an approved follow-on stage.");
    }
    const documents = documentService(tx);
    const existing = await documents.getIssueDocumentByKey(issue.id, "untzr-evidence");
    const saved = await documents.upsertIssueDocument({
      issueId: issue.id, key: "untzr-evidence", title: "Untzr stage evidence", format: "markdown",
      body: JSON.stringify({ sha: publication.startingCommit, ...result }),
      baseRevisionId: existing?.latestRevisionId ?? null,
      createdByAgentId: binding.agentId, createdByRunId: binding.runId,
    });
    const status = binding.agentId === publication.implementerAgentId ? issue.status
      : await completeAssignedIssue(tx, issue, binding);
    return { issueId: issue.id, runId: binding.runId, revisionId: saved.document.latestRevisionId,
      sha: publication.startingCommit, status };
  });
}

export async function finishUntzrImplementation(db: Db, binding: RunBinding, raw: unknown) {
  const { revisionId, sha256 } = finishSchema.parse(raw);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const { issue, run, actor, publication } = await authorizeUntzrCheckout(tx, binding, true);
    const revision = await documentService(tx).getIssueDocumentRevision(issue.id, "untzr-source", revisionId,
      { requireSignedUntzrSource: true });
    if (!revision?.isLatest || revision.companyId !== issue.companyId ||
        revision.createdByRunId !== run.id || revision.createdByAgentId !== actor.id) {
      throw forbidden("Finish requires the latest signed source receipt from this run.");
    }
    const report = untzrSourceReport.parse(JSON.parse(revision.body));
    if (report.startingCommit !== publication.startingCommit || report.sha256 !== sha256) {
      throw conflict("The signed source receipt does not match the pinned commit and digest.");
    }
    const service = issueService(tx);
    const attachment = await service.getAttachmentById(report.attachmentId, { requireSignedUntzrSource: true });
    if (!attachment || attachment.issueId !== issue.id || attachment.companyId !== issue.companyId ||
        attachment.originatingRunId !== run.id || attachment.createdByAgentId !== actor.id ||
        attachment.sha256 !== sha256 || attachment.byteSize > UNTZR_SOURCE_MAX_BYTES) {
      throw forbidden("Finish requires the matching signed attachment from this run.");
    }
    if (publication.predecessorIssueId && publication.implementerAgentId === actor.id) {
      const documents = documentService(tx);
      const evidence = await documents.getIssueDocumentByKey(issue.id, "untzr-evidence");
      const stage = evidence?.latestRevisionId
        ? await documents.getIssueDocumentRevision(issue.id, "untzr-evidence", evidence.latestRevisionId)
        : null;
      if (!stage?.isLatest || stage.companyId !== issue.companyId || stage.createdByRunId !== run.id ||
          stage.createdByAgentId !== actor.id || stage.createdByUserId) {
        throw conflict("Record the correction checks with record_untzr_stage_result in this run before finishing.");
      }
    }
    const status = await completeAssignedIssue(tx, issue, binding);
    return { issueId: issue.id, runId: run.id, revisionId, sha256, status };
  });
}

export async function submitUntzrSource(db: Db, binding: RunBinding, raw: unknown, storage = getStorageService()) {
  const { path } = untzrSourceToolSchema.parse(raw);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const { issue, run, actor, cwd, publication } = await authorizeUntzrCheckout(tx, binding, true);
    const bytes = await readWorkspaceUploadFile(cwd, path, UNTZR_SOURCE_MAX_BYTES);
    const prefix = Buffer.from("diff --git ");
    if (!bytes.subarray(0, prefix.length).equals(prefix)) throw badRequest("Provide a binary full-index Git diff.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { startingCommit } = publication;
    const documents = documentService(tx);
    const existing = await documents.getIssueDocumentByKey(issue.id, "untzr-source");
    if (existing?.latestRevisionId) {
      const revision = await documents.getIssueDocumentRevision(issue.id, "untzr-source", existing.latestRevisionId,
        { requireSignedUntzrSource: true });
      if (revision?.createdByRunId === run.id) {
        const prior = untzrSourceReport.parse(JSON.parse(revision.body));
        if (prior.sha256 !== sha256 || prior.startingCommit !== startingCommit) {
          throw conflict("This run already submitted a different patch.");
        }
        return { ...prior, revisionId: revision.id, runId: run.id };
      }
    }
    const stored = await storage.putFile({ companyId: issue.companyId, namespace: "issues/" + issue.id,
      originalFilename: "untzr-source.patch", contentType: "application/octet-stream", body: bytes });
    try {
      const attachment = await issueService(tx).createAttachment({
        issueId: issue.id, ...stored, createdByAgentId: actor.id, createdByRunId: run.id, signedUntzrSource: true,
      });
      const report = { attachmentId: attachment.id, startingCommit, sha256 };
      const saved = await documents.upsertIssueDocument({
        issueId: issue.id, key: "untzr-source", title: "Untzr source handoff", format: "markdown", body: JSON.stringify(report),
        baseRevisionId: existing?.latestRevisionId ?? null,
        createdByAgentId: actor.id, createdByRunId: run.id, signedUntzrSource: true,
      });
      return { ...report, revisionId: saved.document.latestRevisionId, runId: run.id };
    } catch (error) {
      // The transaction callback did not return, so these writes cannot commit.
      await storage.deleteObject(issue.companyId, stored.objectKey).catch(() => undefined);
      throw error;
    }
  });
}
