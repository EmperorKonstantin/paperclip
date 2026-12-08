import { afterEach, describe, expect, it, vi } from "vitest";
import { canSubmitUntzrDraft, submitUntzrDraft } from "../services/untzr-draft-result.js";

const issueId = "11111111-1111-4111-8111-111111111111";
const agentId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const issue = {
  id: issueId, assigneeAgentId: agentId, visibility: "private", parentId: "draft-parent",
  workMode: "standard", conversationAgentId: null,
  description: "Prepare a private draft.\n\nUntzr draft demo untzr:11111111-1111-4111-8111-111111111111 writing",
};
const body = "A private draft";
const input = { apiUrl: "http://paperclip.test", token: "run-token", issue, agentId, arguments: { body } };
const issuePath = `http://paperclip.test/api/issues/${issueId}`;
const documentPath = `${issuePath}/documents/untzr-result`;
const doc = { key: "untzr-result", latestRevisionId: revisionId };
const revision = { id: revisionId, issueId, body, createdByAgentId: agentId, isLatest: true };

afterEach(() => vi.unstubAllGlobals());

describe("Untzr private draft result", () => {
  it("only exposes the tool to the assignee of a standard private writing child", () => {
    expect(canSubmitUntzrDraft(issue, agentId)).toBe(true);
    expect(canSubmitUntzrDraft(issue, "other-agent")).toBe(false);
    for (const mismatch of [{ parentId: null }, { visibility: "company" }, { workMode: "plan" },
      { conversationAgentId: agentId }, { description: issue.description.replace(/writing$/, "marketing") }]) {
      expect(canSubmitUntzrDraft({ ...issue, ...mismatch }, agentId)).toBe(false);
    }
  });

  it("saves the scoped result with the run token before completing the issue", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(doc)).mockResolvedValueOnce(Response.json(revision))
      .mockResolvedValueOnce(Response.json({ id: issueId, status: "done" }));
    vi.stubGlobal("fetch", fetch);
    expect(await submitUntzrDraft(input)).toEqual({ issueId, documentKey: "untzr-result", revisionId, status: "done" });
    expect(fetch.mock.calls.map(([url, options]) => [url, options.method, options.headers.Authorization])).toEqual([
      [documentPath, "GET", "Bearer run-token"],
      [documentPath, "PUT", "Bearer run-token"],
      [`${documentPath}/revisions/${revisionId}`, "GET", "Bearer run-token"],
      [issuePath, "PATCH", "Bearer run-token"],
    ]);
    expect(JSON.parse(fetch.mock.calls[1]![1].body)).toMatchObject({ body, baseRevisionId: null, format: "markdown" });
    expect(JSON.parse(fetch.mock.calls[3]![1].body)).toEqual({ status: "done" });
  });

  it("reuses a verified saved draft after a completion failure without writing a second revision", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(doc)).mockResolvedValueOnce(Response.json(revision))
      .mockResolvedValueOnce(Response.json({ id: issueId, status: "done" }));
    vi.stubGlobal("fetch", fetch);
    await expect(submitUntzrDraft(input)).resolves.toMatchObject({ revisionId, status: "done" });
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "GET", "PATCH"]);
  });

  it("does not overwrite or complete with a draft authored by someone else", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(doc))
      .mockResolvedValueOnce(Response.json({ ...revision, createdByAgentId: null }));
    vi.stubGlobal("fetch", fetch);
    await expect(submitUntzrDraft(input)).rejects.toThrow(/verified|authored/);
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "GET"]);
  });

  it("rejects caller-selected targets and does not finish after a failed write", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: "Document is locked" }, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(submitUntzrDraft({ ...input, arguments: { body, issueId: "other-task" } })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expect(submitUntzrDraft(input)).rejects.toThrow("Document is locked");
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "PUT"]);
  });
});
