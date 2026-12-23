import { createHash } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { agents, executionWorkspaces, heartbeatRuns, issues, projects, projectWorkspaces, type Db } from "@paperclipai/db";
import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { logActivity, publishActivity, type ActivityPublication } from "./activity-log.js";
import { currentControllerBootId } from "./controller-process-identity.js";
import { documentService } from "./documents.js";
import { isTaskOwnedLocalWorkspace } from "./fresh-workspace-continuation.js";
import { githubAppProjectBinding } from "./github-app-credentials.js";
import { issueService } from "./issues.js";
import { createArtifactInstaller } from "./native-runtime/artifact-transfer.js";
import { readWorkspaceUploadFile } from "./native-runtime/runner-bridge-tools.js";
import { broker, type UntzrRunScope } from "./native-runtime/untzr-assignment-inputs.js";
import { normalizeProjectRepositoryUrl } from "./project-repositories.js";
import { isLowTrustQuarantined } from "./source-trust.js";
import { resolveCoreTrustPreset } from "./trust-preset-resolver.js";
import { brokerRead } from "./untzr-broker-read.js";
import { completeAssignedIssue, UNTZR_SOURCE_MAX_BYTES } from "./untzr-source-handoff.js";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const schema = z.object({
  action: z.enum(["checkout", "finish", "block"]),
  expectedSha: sha.optional(),
  patchPath: z.string().min(1).max(1000).optional(),
  verdict: z.enum(["pass", "advisory", "changes_requested"]).optional(),
  summary: z.string().trim().min(1).max(4000).optional(),
}).strict();
export const pilotTool = {
  name: "untzr_pilot_assignment",
  description: "Checkout the exact approved Git snapshot. Finish with expectedSha from checkout, verdict and summary. Only implementation and corrections must supply patchPath to their full-index binary Git diff. Block with a summary when a check cannot proceed. No Git or Paperclip network calls from the shell.",
  inputSchema: z.toJSONSchema(schema),
};
const receipt = z.object({
  parent: z.uuid(), base: sha, sha,
  context: z.object({
    issue_id: z.uuid(), agent_id: z.uuid(), workspace_id: z.uuid(), run_id: z.uuid(),
    branch: z.string().regex(/^untzr\/[a-f0-9]{16}$/), repository: z.string().min(1),
    role: z.enum(["implementation", "fix", "review", "qa", "triage", "repair"]),
    assignment: z.string().min(1), task_key: z.string().min(1),
  }).strict(),
  pack: z.string().optional(), digest: z.string().regex(/^[a-f0-9]{64}$/).optional(), shallow: z.array(sha).optional(),
}).strict();
type PilotScope = UntzrRunScope & { repositoryId: string; executionWorkspaceId: string };
type Binding = Pick<UntzrRunScope, "companyId" | "agentId" | "issueId" | "runId">;

export function pilotMarker(description?: string | null) {
  return !!description && (/^Untzr stage assignment [^\n]+\nApproved Untzr task /.test(description) ||
    (/^Required GitHub task branch: untzr\/[a-f0-9]{16}\./m.test(description) && /^Untzr approved input snapshot$/m.test(description)));
}

export function pilotAvailable(issue: typeof issues.$inferSelect, agentId: string) {
  if (!issue.projectId || !issue.projectWorkspaceId || !issue.executionWorkspaceId || issue.untzrExecution ||
      issue.workMode !== "standard" || issue.executionPolicy?.untzrReportOnly || isLowTrustQuarantined(issue.sourceTrust) ||
      !pilotMarker(issue.description) || issue.assigneeAgentId !== agentId || !["todo", "in_progress"].includes(issue.status)) return false;
  const binding = githubAppProjectBinding(issue.companyId, issue.projectId);
  return binding?.workspaceId === issue.projectWorkspaceId && binding.agentIds.includes(agentId);
}

async function verifyPilotRun(db: Db, binding: Binding, workspaceId: string, lock = false) {
  const { companyId, agentId, issueId, runId } = binding;
  const runQuery = db.select({ issueId: heartbeatRuns.issueId, nativeIssueId: heartbeatRuns.nativeIssueId,
    contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId),
    eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "legacy"),
    eq(heartbeatRuns.controllerBootId, currentControllerBootId()),
    gt(heartbeatRuns.controllerLeaseExpiresAt, sql`clock_timestamp()`)));
  const [run] = await (lock ? runQuery.for("no key update") : runQuery);
  if (!run || run.contextSnapshot?.executionWorkspaceId !== workspaceId ||
      ![run.issueId, run.contextSnapshot.issueId].includes(issueId) ||
      [run.issueId, run.nativeIssueId, run.contextSnapshot.issueId].some(id => id != null && id !== issueId)) {
    throw forbidden("The pilot run or execution workspace changed.");
  }
}

async function authorize(db: Db, binding: Binding, lock = false) {
  const { companyId, agentId, issueId, runId } = binding;
  const issueQuery = db.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
  const [issue] = await (lock ? issueQuery.for("no key update") : issueQuery);
  if (!issue || !pilotAvailable(issue, agentId) || issue.executionRunId !== runId || !issue.projectId ||
      !issue.projectWorkspaceId || !issue.executionWorkspaceId) throw forbidden("No active pilot issue for this agent.");
  const projectId = issue.projectId, workspaceId = issue.projectWorkspaceId;
  await verifyPilotRun(db, binding, issue.executionWorkspaceId);
  const [row] = await db.select({ workspace: executionWorkspaces, repo: projectWorkspaces, agent: agents, project: projects })
    .from(executionWorkspaces)
    .innerJoin(projectWorkspaces, and(eq(projectWorkspaces.id, workspaceId), eq(projectWorkspaces.companyId, companyId),
      eq(projectWorkspaces.projectId, projectId)))
    .innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, agentId)))
    .innerJoin(projects, and(eq(projects.companyId, companyId), eq(projects.id, projectId)))
    .where(and(eq(executionWorkspaces.companyId, companyId), eq(executionWorkspaces.id, issue.executionWorkspaceId),
      eq(executionWorkspaces.projectWorkspaceId, workspaceId), eq(executionWorkspaces.projectId, projectId))).limit(1);
  const app = githubAppProjectBinding(companyId, projectId);
  if (!row?.workspace.cwd || !row.workspace.sourceIssueId || !app || !row.repo.repoUrl ||
      (row.repo.metadata?.githubRepositoryId ?? row.repo.metadata?.untzrRepository) !== app.repositoryId ||
      row.project.archivedAt || row.project.visibility !== "private" || row.agent.adapterType !== "codex_local" ||
      ["paused", "terminated", "pending_approval", "error"].includes(row.agent.status) ||
      resolveCoreTrustPreset({ companyId, agent: row.agent, project: row.project, issue }).kind !== "standard" ||
      row.workspace.mode !== "isolated_workspace" || row.workspace.strategyType !== "git_worktree" ||
      !isTaskOwnedLocalWorkspace(row.workspace, row.workspace.sourceIssueId)) throw forbidden("Invalid private pilot workspace.");
  const scope: PilotScope = { ...binding, projectId, workspaceId, executionWorkspaceId: issue.executionWorkspaceId,
    repositoryId: app.repositoryId };
  return { issue, scope, root: row.workspace.cwd, parent: row.workspace.sourceIssueId,
    repository: normalizeProjectRepositoryUrl(row.repo.repoUrl).fullName };
}

export async function requestPilot(scope: PilotScope, operation: { parentIssueId: string; repository: string; checkout: boolean; expectedSha?: string; sourceBase64?: string },
  env = process.env) {
  const { endpoint, token } = broker(scope, env);
  const url = new URL("./pilot-bridge", endpoint);
  const init = { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ ...scope, ...operation }) };
  const response = operation.sourceBase64
    ? await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120_000) })
        .catch(() => { throw new Error("Publication unconfirmed. Reconcile the identical patch for this run."); })
    : await brokerRead(url, init, "Untzr pilot verification", 60_000);
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("Untzr pilot broker HTTP " + response.status +
      (response.status === 409 ? ". Check the exact ref and pending publication." : ". Check the active assignment and relay."));
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > (operation.checkout ? 46 * 1024 * 1024 : 16_384)) throw new Error();
      chunks.push(next.value);
    }
    const data = receipt.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const context = data.context;
    const writing = ["implementation", "fix"].includes(context.role);
    if (data.parent !== operation.parentIssueId || context.repository.toLowerCase() !== operation.repository.toLowerCase() ||
        context.issue_id !== scope.issueId || context.run_id !== scope.runId || context.agent_id !== scope.agentId ||
        context.workspace_id !== scope.executionWorkspaceId || (operation.expectedSha && operation.expectedSha !== data.base) ||
        (context.role === "implementation") !== (data.parent === scope.issueId) ||
        (operation.sourceBase64 ? !writing || data.sha === data.base : data.sha !== data.base) ||
        (!operation.checkout && writing !== Boolean(operation.sourceBase64))) throw new Error();
    return data;
  } catch {
    throw new Error("Unverified pilot receipt. Check the task ref and original run before retrying.");
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

export async function installSnapshot(root: string, data: z.infer<typeof receipt>, authorize: () => Promise<void>) {
  const bytes = Buffer.from(data.pack ?? "", "base64");
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (bytes.subarray(0, 4).toString() !== "PACK" || hash !== data.digest || !data.shallow ||
      bytes.length > 32 * 1024 * 1024) throw conflict("Invalid pilot checkout snapshot.");
  const destination = "untzr-" + hash + ".pack";
  await createArtifactInstaller(root)({ destination, bytes, byteSize: bytes.length, sha256: hash, authorize, verifyOnly: false });
  return { destination, sha: data.sha, shallow: data.shallow, context: data.context,
    instructions: "Use a new empty directory for this checkout. Run git init there, then git index-pack --stdin < ../" +
      destination + ". Write the returned shallow commit IDs one per line to .git/shallow if present. " +
      "Run git checkout --detach " + data.sha + " and verify HEAD and a clean status. Never overwrite a prior checkout. " +
      "Use ordinary local Git, never a network remote. For implementation or fix stage the intended files and save " +
      "git diff --cached --binary --full-index HEAD to a patch outside the checkout in your workspace." };
}

export async function callPilotTool(db: Db, binding: Binding, raw: unknown) {
  const args = schema.parse(raw);
  const initial = await authorize(db, binding);
  const { scope, root, parent, repository } = initial;
  const recheck = async (tx = db, lock = false) => {
    const current = await authorize(tx, binding, lock);
    if (current.root !== root || current.parent !== parent || current.repository !== repository ||
        current.issue.description !== initial.issue.description || JSON.stringify(current.scope) !== JSON.stringify(scope)) {
      throw forbidden("The active pilot binding changed.");
    }
    return current.issue;
  };
  const checkout = args.action === "checkout";
  if (!checkout && !args.summary) throw conflict("Include the check results or blocker.");
  if (args.action === "finish" && (!args.expectedSha || !args.verdict)) throw conflict("Provide the checkout SHA and verdict.");
  if (args.patchPath && (args.action !== "finish" || args.verdict !== "pass")) throw forbidden("Only completed engineering work can submit a patch.");
  let report: z.infer<typeof receipt> | undefined;
  if (args.action !== "block") {
    const patch = args.patchPath ? await readWorkspaceUploadFile(root, args.patchPath, UNTZR_SOURCE_MAX_BYTES) : null;
    if (patch && !patch.subarray(0, 11).equals(Buffer.from("diff --git "))) throw conflict("A binary full-index diff is required.");
    await recheck();
    report = await requestPilot(scope, { checkout, expectedSha: args.expectedSha, sourceBase64: patch?.toString("base64"),
      parentIssueId: parent, repository });
    if (report.parent !== parent || report.context.repository.toLowerCase() !== repository.toLowerCase()) {
      throw forbidden("The pilot repository or owning issue changed.");
    }
    if (checkout) return installSnapshot(root, report, async () => { await recheck(); });
  }
  const publications: ActivityPublication[] = [];
  const outcome = await db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const issue = await recheck(tx, true);
    let status: string;
    let revisionId: string | null = null;
    if (report) {
      const documents = documentService(tx);
      const existing = await documents.getIssueDocumentByKey(issue.id, "untzr-evidence");
      const saved = await documents.upsertIssueDocument({
        issueId: issue.id, key: "untzr-evidence", title: "Untzr assignment evidence", format: "markdown",
        body: JSON.stringify({ sha: report.sha, context: report.context, summary: args.summary, verdict: args.verdict }),
        baseRevisionId: existing?.latestRevisionId ?? null, createdByAgentId: binding.agentId, createdByRunId: binding.runId,
      });
      revisionId = saved.document.latestRevisionId;
      status = await completeAssignedIssue(tx, issue, binding);
    } else {
      const updated = await issueService(tx).update(issue.id, {
        status: "blocked", unblockDescriptor: { owner: "board", action: "Untzr pilot blocked. " + args.summary!.slice(0, 400) },
        companyGuard: binding.companyId, actorAgentId: binding.agentId, actorRunId: binding.runId,
        expectedExecutionLock: { executionRunId: issue.executionRunId, checkoutRunId: issue.checkoutRunId },
      }, tx);
      if (updated?.status !== "blocked") throw conflict("Could not record the pilot blocker.");
      status = updated.status;
    }
    const details = { status, revisionId, sha: report?.sha ?? null };
    await logActivity(tx, { companyId: binding.companyId, actorType: "agent", actorId: binding.agentId,
      agentId: binding.agentId, runId: binding.runId, action: "issue.updated", entityType: "issue", entityId: binding.issueId,
      details }, publications);
    // Keep the issue locked, but permit controller renewal during document,
    // issue and activity writes. A lost binding here rolls all of them back.
    await verifyPilotRun(tx, binding, scope.executionWorkspaceId, true);
    return { ...details, issueId: binding.issueId, runId: binding.runId };
  });
  for (const publication of publications) publishActivity(publication);
  return outcome;
}
