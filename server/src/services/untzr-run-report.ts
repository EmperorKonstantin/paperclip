import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { documentService } from "./documents.js";
import { hasUntzrApprovedInputs, prepareUntzrRunInputs } from "./native-runtime/untzr-assignment-inputs.js";
import { completeAssignedIssue } from "./untzr-source-handoff.js";
import { UNTZR_RUN_REPORT_KEY } from "./untzr-run-report-key.js";

export const UNTZR_RUN_REPORT = "save_untzr_run_report";
const reportSchema = z.object({ summary: z.string().trim().min(1).max(5000) }).strict();
export const untzrRunReportDefinition = {
  name: UNTZR_RUN_REPORT,
  description: "Save the verified report for this owner-approved read-only Untzr run and complete the assignment. Include only the requested evidence. Leave secrets and private source content out of the report.",
  inputSchema: z.toJSONSchema(reportSchema),
};

type RunBinding = { companyId: string; issueId: string; agentId: string; runId: string };

export function allowsUntzrRunReport(issue: Pick<typeof issues.$inferSelect, "description" | "executionPolicy" | "untzrExecution">) {
  return issue.executionPolicy?.untzrReportOnly === true && !issue.untzrExecution?.publication
    && hasUntzrApprovedInputs(issue.description);
}

export async function saveUntzrRunReport(db: Db, binding: RunBinding, raw: unknown) {
  const { summary } = reportSchema.parse(raw);
  const body = JSON.stringify({ type: "untzr-run-report-v1", issueId: binding.issueId, runId: binding.runId,
    agentId: binding.agentId, summary });
  const previous = await documentService(db).getIssueDocumentByKey(binding.issueId, UNTZR_RUN_REPORT_KEY);
  const verified = previous ? false : Boolean(await prepareUntzrRunInputs(db, binding));
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, binding.companyId),
      eq(issues.id, binding.issueId))).for("update");
    if (!issue || !allowsUntzrRunReport(issue) || issue.assigneeAgentId !== binding.agentId) {
      throw forbidden("Saving a terminal report requires an owner-approved read-only Untzr assignment.");
    }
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
    const saved = await documents.upsertIssueDocument({
      issueId: issue.id, key: UNTZR_RUN_REPORT_KEY, title: "Untzr run report", format: "markdown",
      body, baseRevisionId: null, createdByAgentId: binding.agentId, createdByRunId: binding.runId,
    });
    const status = await completeAssignedIssue(tx, issue, binding);
    return { issueId: issue.id, runId: binding.runId, revisionId: saved.document.latestRevisionId, status };
  });
}
