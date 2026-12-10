import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@paperclipai/db";
import { beforeEach, expect, test, vi } from "vitest";
import { allowsUntzrRunReport, approveUntzrRunReport, saveUntzrRunReport } from "./untzr-run-report.js";
import { prepareUntzrRunInputs } from "./native-runtime/untzr-assignment-inputs.js";
import { documentService } from "./documents.js";
import { issueService } from "./issues.js";
import { completeAssignedIssue } from "./untzr-source-handoff.js";

vi.mock("./documents.js", () => ({ documentService: vi.fn() }));
vi.mock("./issues.js", () => ({ issueService: vi.fn() }));
vi.mock("./untzr-source-handoff.js", () => ({ completeAssignedIssue: vi.fn() }));
vi.mock("./native-runtime/untzr-assignment-inputs.js", async original => ({
  ...await original<typeof import("./native-runtime/untzr-assignment-inputs.js")>(),
  prepareUntzrRunInputs: vi.fn(),
}));

const binding = { issueId: "issue", runId: "run", agentId: "agent", companyId: "company" };
const base = { id: binding.issueId, description: "Untzr approved input snapshot",
  executionPolicy: { mode: "normal" as const, commentRequired: true, stages: [], untzrReportOnly: true },
  untzrExecution: null, status: "in_progress", executionRunId: binding.runId, assigneeAgentId: binding.agentId,
  executionWorkspaceId: "checkout" };

beforeEach(() => vi.resetAllMocks());

test("report-only completion saves one run-bound receipt and replays that receipt", async () => {
  const issue = { ...base, untzrExecution: { publication: {} } };
  expect(allowsUntzrRunReport(issue)).toBe(true);
  expect(allowsUntzrRunReport({ ...issue, executionPolicy: null })).toBe(false);
  expect(allowsUntzrRunReport({ ...issue, description: "No approved input snapshot" })).toBe(false);
  expect(allowsUntzrRunReport({ ...issue,
    untzrExecution: { publication: { predecessorIssueId: "prior-assignment" } } })).toBe(false);
  const run = { id: binding.runId, context: { issueId: binding.issueId, executionWorkspaceId: "checkout" } };
  let selected = 0;
  const db = {
    transaction: (fn: (tx: Db) => unknown) => fn(db),
    select: () => ({ from: () => ({ where: () => ({ for: async () => [selected++ ? run : issue] }) }) }),
  } as unknown as Db;
  let body: string | undefined;
  let existingSource = true;
  const documents = {
    getIssueDocumentByKey: vi.fn(async (_issueId: string, key: string) =>
      (key === "untzr-source" ? existingSource : body) ? { latestRevisionId: "revision" } : null),
    getIssueDocumentRevision: vi.fn(async () => ({ id: "revision", isLatest: true, body,
      createdByRunId: binding.runId, createdByAgentId: binding.agentId, createdByUserId: null })),
    upsertIssueDocument: vi.fn(async (input: { body: string }) => {
      body = input.body;
      return { document: { latestRevisionId: "revision" } };
    }),
  };
  vi.mocked(documentService).mockReturnValue(documents as unknown as ReturnType<typeof documentService>);
  vi.mocked(prepareUntzrRunInputs).mockResolvedValue({ ...binding, projectId: "project", workspaceId: "workspace" });
  vi.mocked(completeAssignedIssue).mockImplementation(async () => {
    issue.status = "done";
    return "done";
  });
  const request = { summary: "Verified the approved checkout" };
  await expect(saveUntzrRunReport(db, binding, request)).rejects.toThrow("already has a source handoff");
  expect(documents.upsertIssueDocument).not.toHaveBeenCalled();
  selected = 0;
  existingSource = false;
  await expect(saveUntzrRunReport(db, binding, request)).resolves.toEqual({
    issueId: binding.issueId, runId: binding.runId, revisionId: "revision", status: "done",
  });
  selected = 0;
  await expect(saveUntzrRunReport(db, binding, request)).resolves.toMatchObject({ revisionId: "revision" });
  selected = 0;
  await expect(saveUntzrRunReport(db, { ...binding, runId: "other" }, request)).rejects.toThrow("already saved");
  expect(documents.upsertIssueDocument).toHaveBeenCalledTimes(1);
  expect(completeAssignedIssue).toHaveBeenCalledTimes(1);
});

test("board approval restricts a blocked checkout before any source handoff", async () => {
  const issue = { ...base, status: "blocked", checkoutRunId: null, executionRunId: null as string | null,
    executionPolicy: { ...base.executionPolicy, untzrReportOnly: false } };
  const db = {
    transaction: (fn: (tx: Db) => unknown) => fn(db),
    select: () => ({ from: () => ({ where: () => ({ for: async () => [issue] }) }) }),
  } as unknown as Db;
  const getIssueDocumentByKey = vi.fn().mockResolvedValueOnce({ latestRevisionId: "source" }).mockResolvedValue(null);
  vi.mocked(documentService).mockReturnValue({ getIssueDocumentByKey } as unknown as ReturnType<typeof documentService>);
  const update = vi.fn(async (_id, changes) => {
    issue.executionPolicy = changes.executionPolicy;
    return issue;
  });
  vi.mocked(issueService).mockReturnValue({ update } as unknown as ReturnType<typeof issueService>);
  const approval = { ...binding, userId: "owner" };

  issue.executionRunId = binding.runId;
  await expect(approveUntzrRunReport(db, approval)).rejects.toThrow("before source handoff");
  issue.executionRunId = null;
  await expect(approveUntzrRunReport(db, approval)).rejects.toThrow("before source handoff");
  expect(update).not.toHaveBeenCalled();

  await expect(approveUntzrRunReport(db, approval)).resolves.toEqual({ issueId: binding.issueId, reportOnly: true });
  await expect(approveUntzrRunReport(db, approval)).resolves.toEqual({ issueId: binding.issueId, reportOnly: true });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0]?.[1].executionPolicy.untzrReportOnly).toBe(true);
});

test.each(["report_only", "review_only"] as const)("saves %s only from the approved clean checkout", async purpose => {
  const cwd = mkdtempSync(join(tmpdir(), "untzr-read-only-"));
  try {
    const git = (...args: string[]) => execFileSync("/usr/bin/git", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    git("init");
    writeFileSync(join(cwd, "fixture.txt"), "approved");
    git("add", "fixture.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Approved");
    const commit = git("rev-parse", "HEAD");
    const issue = { ...base, untzrExecution: { readOnly: { purpose, commit: "0".repeat(40) } } };
    const run = { id: binding.runId, context: { issueId: binding.issueId, executionWorkspaceId: "checkout" } };
    let selected = 0;
    const db = {
      transaction: (fn: (tx: Db) => unknown) => fn(db),
      select: () => ({ from: () => ({ where: () => {
        const index = selected++;
        return index === 2 ? [{ cwd }] : { for: async () => [index === 0 ? issue : run] };
      } }) }),
    } as unknown as Db;
    const getIssueDocumentByKey = vi.fn().mockResolvedValue(null);
    const upsertIssueDocument = vi.fn().mockResolvedValue({ document: { latestRevisionId: "revision" } });
    vi.mocked(documentService).mockReturnValue({ getIssueDocumentByKey, upsertIssueDocument } as unknown as ReturnType<typeof documentService>);
    vi.mocked(prepareUntzrRunInputs).mockResolvedValue({ ...binding, projectId: "project", workspaceId: "workspace" });
    vi.mocked(completeAssignedIssue).mockResolvedValue("done");
    const report = { summary: "Checked the approved criteria." };
    await expect(saveUntzrRunReport(db, binding, report)).rejects.toThrow("exact approved commit");
    selected = 0;
    issue.untzrExecution.readOnly.commit = commit;
    writeFileSync(join(cwd, "fixture.txt"), "unapproved mutation");
    await expect(saveUntzrRunReport(db, binding, report)).rejects.toThrow("clean tracked checkout");
    expect(upsertIssueDocument).not.toHaveBeenCalled();
    selected = 0;
    git("restore", "fixture.txt");
    await expect(saveUntzrRunReport(db, binding, report)).resolves.toMatchObject({ status: "done" });
    expect(JSON.parse(upsertIssueDocument.mock.calls[0]?.[0].body)).toMatchObject({ purpose, commit, runId: binding.runId });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
