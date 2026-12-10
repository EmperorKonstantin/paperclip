import { and, eq, sql } from "drizzle-orm";
import { executionWorkspaces, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { isTaskOwnedLocalWorkspace } from "./fresh-workspace-continuation.js";
import { createArtifactInstaller } from "./native-runtime/artifact-transfer.js";
import {
  DOWNLOAD_UNTZR_INPUT, READ_UNTZR_INPUTS, downloadUntzrRunInput, hasUntzrApprovedInputs,
  readUntzrRunInputs, resolveUntzrRunScope, untzrInputDefinitions, type UntzrRunScope,
} from "./native-runtime/untzr-assignment-inputs.js";

type ToolRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "status">;
type ToolIssue = Pick<typeof issues.$inferSelect, "id" | "description" | "assigneeAgentId" | "executionRunId">;

export function legacyUntzrToolDefinitions(run: ToolRun, issue: ToolIssue) {
  return run.status === "running" && issue.assigneeAgentId === run.agentId && issue.executionRunId === run.id
    && hasUntzrApprovedInputs(issue.description) ? untzrInputDefinitions : [];
}

export async function localWorkspaceRoot(db: Db, scope: UntzrRunScope): Promise<string> {
  const [row] = await db.select({ workspace: executionWorkspaces }).from(executionWorkspaces)
    .innerJoin(issues, and(
      eq(issues.companyId, scope.companyId), eq(issues.id, scope.issueId),
      eq(issues.projectId, scope.projectId), eq(issues.projectWorkspaceId, scope.workspaceId),
      eq(issues.assigneeAgentId, scope.agentId), eq(issues.executionRunId, scope.runId),
      eq(issues.executionWorkspaceId, executionWorkspaces.id),
    ))
    .innerJoin(heartbeatRuns, and(
      eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.id, scope.runId),
      eq(heartbeatRuns.agentId, scope.agentId), eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "legacy"),
      sql`${executionWorkspaces.id}::text = ${heartbeatRuns.contextSnapshot}->>'executionWorkspaceId'`,
    ))
    .where(and(
      eq(executionWorkspaces.companyId, scope.companyId), eq(executionWorkspaces.projectId, scope.projectId),
      eq(executionWorkspaces.projectWorkspaceId, scope.workspaceId),
    )).limit(1);
  if (!row?.workspace.cwd || !isTaskOwnedLocalWorkspace(row.workspace, scope.issueId)) {
    throw forbidden("Untzr approved file delivery requires the running assignment's isolated checkout.");
  }
  return row.workspace.cwd;
}

export async function callLegacyUntzrTool(
  db: Db, run: ToolRun, issue: ToolIssue, name: string, args: unknown, env = process.env,
) {
  if (!legacyUntzrToolDefinitions(run, issue).some(tool => tool.name === name)) {
    throw forbidden("Untzr inputs are unavailable for this run.");
  }
  const scope = await resolveUntzrRunScope(db, { companyId: run.companyId, issueId: issue.id, agentId: run.agentId, runId: run.id });
  if (!scope) throw forbidden("The approved Untzr assignment is unavailable.");
  if (name === READ_UNTZR_INPUTS) return readUntzrRunInputs(scope, args, env);
  if (name !== DOWNLOAD_UNTZR_INPUT) throw forbidden("Untzr tool is unavailable.");
  const root = await localWorkspaceRoot(db, scope);
  return downloadUntzrRunInput(scope, args, createArtifactInstaller(root), async () => {
    if (await localWorkspaceRoot(db, scope) !== root) {
      throw forbidden("The isolated checkout changed during Untzr file delivery.");
    }
  }, false, env);
}
