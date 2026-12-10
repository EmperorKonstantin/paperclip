import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Db } from "@paperclipai/db";
import { expect, test, vi } from "vitest";
import { callLegacyUntzrTool, legacyUntzrToolDefinitions } from "../untzr-project-tools.js";
import { createArtifactInstaller } from "./artifact-transfer.js";
import { downloadUntzrRunInput, prepareUntzrRunInputs, readUntzrRunInputs } from "./untzr-assignment-inputs.js";

test("the active Untzr assignment preflights and downloads exact bytes through its private broker", async () => {
  const scope = { companyId: "company", issueId: "issue", agentId: "agent", runId: "run", projectId: "project", workspaceId: "workspace" };
  const { agentId, runId, projectId, workspaceId } = scope;
  const issue = { description: "Untzr approved input snapshot", agentId, runId, projectId, workspaceId };
  const legacyRun = { id: runId, status: "running", companyId: scope.companyId, agentId };
  const legacyIssue = { id: scope.issueId, assigneeAgentId: agentId, executionRunId: runId, description: issue.description };
  expect(legacyUntzrToolDefinitions(legacyRun, legacyIssue).map(tool => tool.name))
    .toEqual(["read_untzr_assignment_inputs", "download_untzr_assignment_input"]);
  expect(legacyUntzrToolDefinitions({ ...legacyRun, id: "other-run" }, legacyIssue)).toEqual([]);
  expect(legacyUntzrToolDefinitions({ ...legacyRun, status: "cancelled" }, legacyIssue)).toEqual([]);
  expect(legacyUntzrToolDefinitions(legacyRun, { ...legacyIssue, description: "Ordinary task" })).toEqual([]);

  const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [issue] }) }) }) } as unknown as Db;
  const token = "test-untzr-assignment-service-token";
  const jpeg = Buffer.from([255, 216, 255, 1, 2, 3, 255, 217]);
  const input = { id: 123, name: "reference.jpg", media_type: "image/jpeg", size: jpeg.length };
  const description = "A".repeat(5000) + "😀";
  const manifest = { context: { revision: 17, brief: "Pinned brief",
    documents: [{ title: "Design", kind: "technical_design", content: description }] }, files: [input] };
  const requests: unknown[] = [];
  let availability = 200;
  let transfer = jpeg;
  const broker = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
    requests.push({ path: request.url, method: request.method, token: request.headers.authorization, body: parsed });
    if (availability !== 200) {
      response.writeHead(availability).end();
    } else if (parsed.fileId === input.id) {
      response.writeHead(200, { "Content-Type": input.media_type }).end(transfer);
    } else {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(manifest));
    }
  });
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  const { port } = broker.address() as AddressInfo;
  const env = { PAPERCLIP_GITHUB_APP_CREDENTIAL_URL: "http://127.0.0.1:" + port + "/api/v1/internal/paperclip/github-installation-credential",
    PAPERCLIP_GITHUB_APP_SERVICE_TOKEN: token };
  const workspace = await mkdtemp(join(tmpdir(), "paperclip-untzr-inputs-"));
  try {
    expect(await prepareUntzrRunInputs(db, scope, env)).toEqual(scope);
    expect(requests[0]).toEqual({ path: "/api/v1/internal/paperclip/assignment-inputs", method: "POST", token: "Bearer " + token, body: scope });
    expect(await readUntzrRunInputs(scope, {}, env)).toMatchObject({ revision: 17, brief: "Pinned brief", files: [input] });
    expect(await readUntzrRunInputs(scope, { documentIndex: 0 }, env)).toMatchObject({ nextOffset: 5000 });
    expect(await readUntzrRunInputs(scope, { documentIndex: 0, offset: 5000 }, env)).toMatchObject({ content: "😀", nextOffset: null });
    let workspaceRoot: string | null = workspace;
    const scopedDb = { select: () => {
      const query = { from: () => query, innerJoin: () => query, where: () => query, limit: async () => [
        { ...issue, workspace: { cwd: workspaceRoot, sourceIssueId: scope.issueId, mode: "isolated_workspace",
          status: "active", providerType: "git_worktree" } },
      ] };
      return query;
    } } as unknown as Db;
    const boundTool = (name: string, args: unknown) => callLegacyUntzrTool(scopedDb, legacyRun, legacyIssue, name, args, env);
    expect(await boundTool("read_untzr_assignment_inputs", {})).toMatchObject({ revision: 17, brief: "Pinned brief" });
    expect(await boundTool("download_untzr_assignment_input", { fileId: input.id, destination: "legacy.jpg" }))
      .toMatchObject({ byteSize: jpeg.length });
    expect(await readFile(join(workspace, "legacy.jpg"))).toEqual(jpeg);
    workspaceRoot = null;
    await expect(boundTool("download_untzr_assignment_input", { fileId: input.id, destination: "denied.jpg" }))
      .rejects.toThrow("isolated checkout");
    await expect(readFile(join(workspace, "denied.jpg"))).rejects.toMatchObject({ code: "ENOENT" });
    const install = createArtifactInstaller(workspace);
    const authorize = vi.fn(async () => undefined);
    const target = { fileId: input.id, destination: "downloaded.jpg" };
    expect(await downloadUntzrRunInput(scope, target, install, authorize, false, env)).toMatchObject({ fileId: input.id, byteSize: jpeg.length });
    expect(await readFile(join(workspace, "downloaded.jpg"))).toEqual(jpeg);
    await expect(downloadUntzrRunInput(scope, target, install, authorize, true, env)).resolves.toMatchObject({ destination: "downloaded.jpg" });
    expect(authorize).toHaveBeenCalled();
    await expect(downloadUntzrRunInput(scope, { ...target, fileId: 321 }, install, authorize, false, env)).rejects.toThrow("did not approve");
    transfer = Buffer.concat([jpeg, Buffer.from([0])]);
    await expect(downloadUntzrRunInput(scope, target, install, authorize, false, env)).rejects.toThrow("could not be verified");
    availability = 409;
    await expect(prepareUntzrRunInputs(db, scope, env)).rejects.toThrow("HTTP 409");
    availability = 403;
    await expect(readUntzrRunInputs(scope, {}, env)).rejects.toThrow("HTTP 403");
    issue.runId = "different-run";
    await expect(prepareUntzrRunInputs(db, scope, env)).rejects.toThrow("active assignment");
    issue.description = "Ordinary Paperclip task";
    await expect(prepareUntzrRunInputs(db, scope, env)).resolves.toBeUndefined();
  } finally {
    broker.closeAllConnections();
    await new Promise<void>(resolve => broker.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
}, 20_000);
