import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { issues, heartbeatRuns, type Db } from "@paperclipai/db";
import { documentService } from "./documents.js";
import { issueService } from "./issues.js";
import { callPilotTool, installSnapshot, pilotMarker, requestPilot } from "./untzr-pilot-bridge.js";

vi.mock("./documents.js", () => ({ documentService: vi.fn() }));
vi.mock("./issues.js", () => ({ issueService: vi.fn() }));
vi.mock("./activity-log.js", () => ({ logActivity: vi.fn(), publishActivity: vi.fn() }));

const scope = { companyId: randomUUID(), agentId: randomUUID(), issueId: randomUUID(), runId: randomUUID(),
  projectId: randomUUID(), workspaceId: randomUUID(), repositoryId: "123", executionWorkspaceId: randomUUID() };
const env = {
  PAPERCLIP_GITHUB_APP_CREDENTIAL_URL: "http://127.0.0.1:18199/api/v1/internal/paperclip/github-installation-credential",
  PAPERCLIP_GITHUB_APP_SERVICE_TOKEN: "test-service-credential-for-the-private-broker",
  PAPERCLIP_GITHUB_APP_PROJECTS: JSON.stringify([{ companyId: scope.companyId, projectId: scope.projectId,
    workspaceId: scope.workspaceId, repositoryId: scope.repositoryId, agentIds: [scope.agentId] }]),
};
const checkout = { checkout: true, parentIssueId: scope.issueId, repository: "org/repo" };
const base = "a".repeat(40);
const bytes = Buffer.from("PACKsynthetic");
const report = { parent: scope.issueId, base, sha: base, shallow: [base], digest: createHash("sha256").update(bytes).digest("hex"),
  pack: bytes.toString("base64"), context: { issue_id: scope.issueId, agent_id: scope.agentId, workspace_id: scope.executionWorkspaceId,
    run_id: scope.runId, task_key: "task", branch: "untzr/0123456789abcdef", repository: "org/repo", role: "implementation" as const,
    assignment: scope.issueId } };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test("review records authenticated evidence, and a changed run cannot mark the stage done", async () => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const parent = randomUUID();
  const issue = { id: scope.issueId, companyId: scope.companyId, projectId: scope.projectId,
    executionWorkspaceId: scope.executionWorkspaceId, projectWorkspaceId: scope.workspaceId, workMode: "standard",
    status: "in_progress", assigneeAgentId: scope.agentId, executionRunId: scope.runId,
    description: "Untzr stage assignment 0:review:0:" + base + ":None\nApproved Untzr task task" };
  const run = { issueId: scope.issueId, contextSnapshot: { executionWorkspaceId: scope.executionWorkspaceId } };
  const workspace = { workspace: { cwd: "/synthetic", sourceIssueId: parent, mode: "isolated_workspace",
    strategyType: "git_worktree", status: "active", providerType: "git_worktree" },
    project: { visibility: "private" }, agent: { adapterType: "codex_local" },
    repo: { repoUrl: "https://github.com/org/repo", metadata: { githubRepositoryId: scope.repositoryId } } };
  const events: string[] = [];
  let revoked = false;
  const db = { transaction: (fn: (tx: Db) => unknown) => fn(db), select: () => {
    let row: unknown;
    const query = { from: (table: unknown) => {
      row = table === issues ? issue : table === heartbeatRuns ? run : workspace;
      return query;
    }, where: () => query, innerJoin: () => query,
      limit: async () => [row], for: async (mode: string) => {
        events.push((row === issue ? "issue" : "run") + ":" + mode);
        return row === run && revoked ? [] : [row];
      }, then: (resolve: (rows: unknown[]) => void) => resolve([row]) };
    return query;
  } } as unknown as Db;
  const binding = { issueId: scope.issueId, runId: scope.runId, companyId: scope.companyId, agentId: scope.agentId };
  const documents = { getIssueDocumentByKey: vi.fn().mockResolvedValue(null),
    upsertIssueDocument: vi.fn().mockResolvedValue({ document: { latestRevisionId: "revision" } }) };
  vi.mocked(documentService).mockReturnValue(documents as unknown as ReturnType<typeof documentService>);
  const update = vi.fn(async (_id, changes) => {
    events.push("update");
    return { status: changes.status };
  });
  vi.mocked(issueService).mockReturnValue({ update } as unknown as ReturnType<typeof issueService>);
  const stage = { ...report, parent, context: { ...report.context, role: "review" } };
  const args = { action: "finish", expectedSha: base, verdict: "pass", summary: "Verified." };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(stage));
  await expect(callPilotTool(db, binding, args)).resolves.toMatchObject({ status: "done", sha: base, revisionId: "revision" });
  expect(events).toEqual(["issue:no key update", "update", "run:no key update"]);
  const written = documents.upsertIssueDocument.mock.calls[0][0];
  expect(written).toMatchObject({ createdByAgentId: scope.agentId, createdByRunId: scope.runId, issueId: scope.issueId });
  expect(JSON.parse(written.body)).toMatchObject({ sha: base, context: stage.context, verdict: "pass" });
  await expect(callPilotTool(db, binding, { action: "block", summary: "No access" })).resolves.toMatchObject({ status: "blocked" });
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockImplementationOnce(async () => {
    run.contextSnapshot.executionWorkspaceId = randomUUID();
    return Response.json(stage);
  });
  await expect(callPilotTool(db, binding, args)).rejects.toThrow("execution workspace changed");
  expect(documents.upsertIssueDocument).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(2);
  run.contextSnapshot.executionWorkspaceId = scope.executionWorkspaceId;
  update.mockImplementationOnce(async (_id, changes) => {
    revoked = true;
    return { status: changes.status };
  });
  await expect(callPilotTool(db, binding, args)).rejects.toThrow("execution workspace changed");
});

test("recognizes the saved pilot handoff and stage, not an ordinary input assignment", () => {
  expect(pilotMarker("Required GitHub task branch: untzr/0123456789abcdef. Use Git\nUntzr approved input snapshot")).toBe(true);
  expect(pilotMarker("Untzr stage assignment 1:qa:0:" + base + ":None\nApproved Untzr task task")).toBe(true);
  expect(pilotMarker("Untzr approved input snapshot")).toBe(false);
});

test("rechecks scope on retry, confines the artifact and never exposes a credential or raw pack to the model", async () => {
  const root = await mkdtemp(join(tmpdir(), "pilot-checkout-"));
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => Response.json(report));
  try {
    const data = await requestPilot(scope, checkout, env);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).toBe("http://127.0.0.1:18199/api/v1/internal/paperclip/pilot-bridge");
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toEqual({ ...scope, ...checkout });
    }
    const check = vi.fn(async () => {});
    const result = await installSnapshot(root, data, check);
    expect(check).toHaveBeenCalledTimes(3);
    expect(await readFile(join(root, result.destination))).toEqual(bytes);
    expect(JSON.stringify(result)).not.toContain(env.PAPERCLIP_GITHUB_APP_SERVICE_TOKEN);
    expect(result).not.toHaveProperty("pack");
    await expect(installSnapshot(root, { ...data, digest: "b".repeat(64) }, check)).rejects.toThrow();
    await expect(installSnapshot(root, data, async () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("denials, stale bindings, malformed receipts and uncertain publication are never retried", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("private", { status: 403 }));
  await expect(requestPilot(scope, checkout, env)).rejects.toThrow("HTTP 403");
  for (const field of ["issue_id", "run_id", "agent_id", "workspace_id"]) {
    fetch.mockResolvedValueOnce(Response.json({ ...report, context: { ...report.context, [field]: randomUUID() } }));
    await expect(requestPilot(scope, checkout, env)).rejects.toThrow("Unverified");
  }
  fetch.mockResolvedValueOnce(Response.json({ ...report, sha: "b".repeat(40) }));
  await expect(requestPilot(scope, checkout, env)).rejects.toThrow("Unverified");
  fetch.mockRejectedValueOnce(new Error("secret"));
  await expect(requestPilot(scope, { ...checkout, checkout: false, sourceBase64: "patch", expectedSha: base }, env))
    .rejects.toThrow("Publication unconfirmed");
  expect(fetch).toHaveBeenCalledTimes(7);
});

test("finish accepts a new engineering head and requires the exact read-only stage SHA", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockResolvedValueOnce(Response.json({ ...report, sha: "b".repeat(40) }));
  const finish = { ...checkout, checkout: false, expectedSha: base };
  expect((await requestPilot(scope, { ...finish, sourceBase64: "patch" }, env)).sha).toBe("b".repeat(40));
  for (const role of ["review", "qa", "triage"]) {
    const parentIssueId = randomUUID();
    const stage = { ...report, parent: parentIssueId, context: { ...report.context, role } };
    fetch.mockImplementation(async () => Response.json(stage));
    expect((await requestPilot(scope, { ...finish, parentIssueId }, env)).sha).toBe(base);
    await expect(requestPilot(scope, { ...finish, parentIssueId, sourceBase64: "patch" }, env)).rejects.toThrow();
  }
});
