import type { Db } from "@paperclipai/db";
import { beforeEach, expect, test, vi } from "vitest";
import { allowsUntzrRunReport, saveUntzrRunReport } from "./untzr-run-report.js";
import { prepareUntzrRunInputs } from "./native-runtime/untzr-assignment-inputs.js";
import { documentService } from "./documents.js";
import { completeAssignedIssue } from "./untzr-source-handoff.js";

vi.mock("./documents.js", () => ({ documentService: vi.fn() }));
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
  const issue = { ...base };
  expect(allowsUntzrRunReport({ ...issue, executionPolicy: null })).toBe(false);
  expect(allowsUntzrRunReport({ ...issue, description: "No approved input snapshot" })).toBe(false);
  const run = { id: binding.runId, context: { issueId: binding.issueId, executionWorkspaceId: "checkout" } };
  let selected = 0;
  const db = {
    transaction: (fn: (tx: Db) => unknown) => fn(db),
    select: () => ({ from: () => ({ where: () => ({ for: async () => [selected++ ? run : issue] }) }) }),
  } as unknown as Db;
  let body: string | undefined;
  const documents = {
    getIssueDocumentByKey: vi.fn(async () => body ? { latestRevisionId: "revision" } : null),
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
