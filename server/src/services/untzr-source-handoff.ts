import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { agents, executionWorkspaces, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { badRequest, conflict, forbidden } from "../errors.js";
import { getStorageService } from "../storage/index.js";
import { documentService } from "./documents.js";
import { issueService } from "./issues.js";
import { readWorkspaceUploadFile } from "./native-runtime/runner-bridge-tools.js";
import { assertUntzrExecution, untzrExecutionSchema } from "./untzr-execution.js";

export const UNTZR_SOURCE_TOOL = "submit_untzr_source";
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

type RunBinding = { companyId: string; issueId: string; agentId: string; runId: string };

export async function submitUntzrSource(db: Db, binding: RunBinding, raw: unknown, storage = getStorageService()) {
  const { path } = untzrSourceToolSchema.parse(raw);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [issue] = await tx.select().from(issues).where(and(
      eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId),
    )).for("update");
    const execution = untzrExecutionSchema.safeParse(issue?.untzrExecution);
    if (!issue || !execution.success || !execution.data.publication || !issue.executionWorkspaceId ||
        issue.workMode !== "standard" || !["todo", "in_progress"].includes(issue.status) ||
        issue.assigneeAgentId !== binding.agentId || issue.executionRunId !== binding.runId) {
      throw forbidden("Untzr source requires an active assignment with an approved repository checkout.");
    }
    const [run] = await tx.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "running"),
    )).for("update");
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
      eq(executionWorkspaces.providerType, "local_fs"),
    ));
    if (!workspace?.cwd) throw forbidden("The verified local checkout is unavailable.");
    const bytes = await readWorkspaceUploadFile(workspace.cwd, path, UNTZR_SOURCE_MAX_BYTES);
    const prefix = Buffer.from("diff --git ");
    if (!bytes.subarray(0, prefix.length).equals(prefix)) throw badRequest("Provide a binary full-index Git diff.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { startingCommit } = execution.data.publication;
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
