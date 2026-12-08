import { z } from "zod";
import { conflict, forbidden } from "../errors.js";
import { fetchPaperclipApi } from "./paperclip-api-loopback.js";

const draftInput = z.object({ body: z.string().trim().min(1).max(6_000) }).strict();
const draftMarker = /^Untzr draft [a-z0-9-]+ untzr:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?::cycle:[1-9][0-9]*)? writing$/;
const documentKey = "untzr-result";
const draftDocument = z.object({ key: z.literal(documentKey), latestRevisionId: z.guid() });
const draftRevision = z.object({ issueId: z.string(), id: z.guid(), body: z.string(), createdByAgentId: z.string().nullable(), isLatest: z.boolean() });

type DraftIssue = {
  id: string;
  assigneeAgentId: string | null;
  visibility: string;
  parentId: string | null;
  workMode: string;
  conversationAgentId: string | null;
  description: string | null;
};

export const untzrDraftResultToolDefinition = {
  name: "submit_untzr_draft_result",
  description: "Save the approved Markdown draft as the private untzr-result document on your current Untzr writing assignment and mark that assignment done. Call this after preparing the deliverable. If completion is interrupted, retry with the same draft.",
  inputSchema: z.toJSONSchema(draftInput),
};

export function canSubmitUntzrDraft(issue: DraftIssue, agentId: string): boolean {
  const marker = issue.description?.trimEnd().split("\n").at(-1) ?? "";
  return issue.assigneeAgentId === agentId && issue.visibility === "private" && Boolean(issue.parentId)
    && issue.workMode === "standard" && !issue.conversationAgentId && draftMarker.test(marker);
}

/** Use the existing run-authenticated document and issue routes for both writes. */
export async function submitUntzrDraft(input: {
  apiUrl: string;
  token: string;
  agentId: string;
  issue: DraftIssue;
  arguments: unknown;
}) {
  if (!canSubmitUntzrDraft(input.issue, input.agentId)) throw forbidden("This run cannot submit an Untzr writing result");
  const { body } = draftInput.parse(input.arguments);
  const issuePath = `/issues/${encodeURIComponent(input.issue.id)}`;
  const documentPath = `${issuePath}/documents/${documentKey}`;
  const request = (method: "GET" | "PUT" | "PATCH", path: string, payload?: unknown) => fetchPaperclipApi({
    apiUrl: input.apiUrl, token: input.token, method, path, body: payload,
  });

  const existing = await request("GET", documentPath);
  const saved = existing.status === 404
    ? await request("PUT", documentPath, { title: "Untzr draft result", format: "markdown", body, baseRevisionId: null })
    : existing;
  const document = draftDocument.parse(await responseBody(saved));
  const revision = draftRevision.parse(await responseBody(await request("GET", `${documentPath}/revisions/${document.latestRevisionId}`)));
  if (revision.issueId !== input.issue.id || revision.id !== document.latestRevisionId || !revision.isLatest
    || revision.createdByAgentId !== input.agentId || revision.body !== body) {
    throw conflict("The latest Untzr draft is not the verified result authored by this agent; it was preserved");
  }

  const completed = z.object({ id: z.string(), status: z.literal("done") })
    .parse(await responseBody(await request("PATCH", issuePath, { status: "done" })));
  return { issueId: completed.id, documentKey, revisionId: revision.id, status: completed.status };
}

async function responseBody(response: Response): Promise<unknown> {
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : `Paperclip draft delivery failed (${response.status})`);
  return result;
}
