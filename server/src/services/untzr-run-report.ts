import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { executionWorkspaces, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { documentService } from "./documents.js";
import { normalizeIssueExecutionPolicy } from "./issue-execution-policy.js";
import { issueService } from "./issues.js";
import { hasUntzrApprovedInputs, prepareUntzrRunInputs } from "./native-runtime/untzr-assignment-inputs.js";
import { completeAssignedIssue } from "./untzr-source-handoff.js";
import { untzrReadOnlySchema } from "./untzr-execution.js";
import { UNTZR_RUN_REPORT_KEY } from "./untzr-run-report-key.js";

export const UNTZR_RUN_REPORT = "save_untzr_run_report";
const reportSchema = z.object({ summary: z.string().trim().min(1).max(5000) }).strict();
export const untzrRunReportDefinition = {
  name: UNTZR_RUN_REPORT,
  description: "Save the verified report for this owner-approved read-only Untzr run and complete the assignment. Include only the requested evidence. Leave secrets and private source content out of the report.",
  inputSchema: z.toJSONSchema(reportSchema),
};

type RunBinding = { companyId: string; issueId: string; agentId: string; runId: string };

function hasPublicationPredecessor(publication: unknown) {
  return Boolean(publication && typeof publication === "object" && "predecessorIssueId" in publication
    && publication.predecessorIssueId);
}

export function allowsUntzrRunReport(issue: Pick<typeof issues.$inferSelect, "description" | "executionPolicy" | "untzrExecution">) {
  return issue.executionPolicy?.untzrReportOnly === true && !hasPublicationPredecessor(issue.untzrExecution?.publication)
    && hasUntzrApprovedInputs(issue.description);
}

export async function approveUntzrRunReport(db: Db, scope: {
  companyId: string; issueId: string; agentId: string; userId: string;
}) {
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, scope.companyId),
      eq(issues.id, scope.issueId))).for("update");
    if (!issue || issue.assigneeAgentId !== scope.agentId || !hasUntzrApprovedInputs(issue.description)) {
      throw forbidden("This issue has no matching approved Untzr assignment.");
    }
    if (issue.status !== "blocked" || issue.executionRunId || issue.checkoutRunId ||
        hasPublicationPredecessor(issue.untzrExecution?.publication) ||
        await documentService(tx).getIssueDocumentByKey(issue.id, "untzr-source")) {
      throw conflict("Report-only retry requires a blocked assignment before source handoff.");
    }
    if (issue.executionPolicy?.untzrReportOnly) return { issueId: issue.id, reportOnly: true };
    const executionPolicy = normalizeIssueExecutionPolicy({ ...issue.executionPolicy, untzrReportOnly: true });
    const updated = await issueService(tx).update(issue.id, {
      companyGuard: scope.companyId,
      actorUserId: scope.userId,
      executionPolicy: { ...executionPolicy },
      description: (issue.description ?? "") + "\n\nUse save_untzr_run_report to submit the report and finish this read-only assignment.",
      expectedExecutionLock: { executionRunId: null, checkoutRunId: null },
    }, tx);
    if (!updated?.executionPolicy?.untzrReportOnly) throw conflict("Paperclip did not confirm report-only approval.");
    return { issueId: issue.id, reportOnly: true };
  });
}

export async function saveUntzrRunReport(db: Db, binding: RunBinding, raw: unknown) {
  const { summary } = reportSchema.parse(raw);
  const previous = await documentService(db).getIssueDocumentByKey(binding.issueId, UNTZR_RUN_REPORT_KEY);
  const verified = previous ? false : Boolean(await prepareUntzrRunInputs(db, binding));
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, binding.companyId),
      eq(issues.id, binding.issueId))).for("update");
    if (!issue || !allowsUntzrRunReport(issue) || issue.assigneeAgentId !== binding.agentId) {
      throw forbidden("Saving a terminal report requires an owner-approved read-only Untzr assignment.");
    }
    const pin = untzrReadOnlySchema.safeParse(issue.untzrExecution?.readOnly);
    if (issue.untzrExecution?.readOnly && !pin.success) throw forbidden("Invalid approved read-only revision.");
    const body = JSON.stringify({ type: "untzr-run-report-v1", issueId: binding.issueId, runId: binding.runId,
      agentId: binding.agentId, ...(pin.success ? pin.data : {}), summary });
    const documents = documentService(tx);
    const existing = await documents.getIssueDocumentByKey(issue.id, UNTZR_RUN_REPORT_KEY);
    if (existing) {
      const receipt = existing.latestRevisionId
        ? await documents.getIssueDocumentRevision(issue.id, UNTZR_RUN_REPORT_KEY, existing.latestRevisionId)
        : null;
      if (receipt?.isLatest && receipt.createdByRunId === binding.runId && receipt.createdByAgentId === binding.agentId
        && !receipt.createdByUserId && receipt.body === body && issue.status === "done") {
        return { issueId: issue.id, runId: binding.runId, revisionId: receipt.id, status: issue.status };
      }
      throw conflict("An Untzr result is already saved for this assignment.");
    }
    if (issue.untzrExecution?.publication && await documents.getIssueDocumentByKey(issue.id, "untzr-source")) {
      throw conflict("This assignment already has a source handoff.");
    }
    const [run] = await tx.select({ id: heartbeatRuns.id, context: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, binding.companyId),
        eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.agentId, binding.agentId),
        eq(heartbeatRuns.status, "running"))).for("update");
    if (!run || issue.executionRunId !== run.id || !issue.executionWorkspaceId ||
      run.context?.executionWorkspaceId !== issue.executionWorkspaceId || run.context?.issueId !== issue.id
      || !["todo", "in_progress"].includes(issue.status)) {
      throw forbidden("The run no longer owns the approved assignment and checkout.");
    }
    if (!verified) throw forbidden("Untzr could not verify the approved assignment.");
    if (pin.success) {
      const [workspace] = await tx.select({ cwd: executionWorkspaces.cwd }).from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, issue.executionWorkspaceId),
          eq(executionWorkspaces.companyId, binding.companyId)));
      if (!workspace?.cwd) throw forbidden("The approved local checkout is unavailable.");
      const git = (args: string[]) => promisify(execFile)("/usr/bin/git", args, {
        cwd: workspace.cwd!, timeout: 5000, maxBuffer: 128 * 1024,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0" },
      });
      const head = await git(["rev-parse", "HEAD"]);
      const tracked = await git(["status", "--porcelain", "--untracked-files=no"]);
      if (head.stdout.trim() !== pin.data.commit || tracked.stdout) {
        throw conflict("A read-only report requires the exact approved commit and a clean tracked checkout.");
      }
    }
    const saved = await documents.upsertIssueDocument({
      issueId: issue.id, key: UNTZR_RUN_REPORT_KEY, title: "Untzr run report", format: "markdown",
      body, baseRevisionId: null, createdByAgentId: binding.agentId, createdByRunId: binding.runId,
    });
    const status = await completeAssignedIssue(tx, issue, binding);
    return { issueId: issue.id, runId: binding.runId, revisionId: saved.document.latestRevisionId, status };
  });
}
