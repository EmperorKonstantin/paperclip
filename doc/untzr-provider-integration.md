# Untzr provider integration

The private Untzr backend calls `POST /api/private/untzr/<action>` with a
dedicated bearer over TLS. Store its SHA-256 digest in
`PAPERCLIP_UNTZR_INTEGRATION_KEY_SHA256`. Provision a distinct high-entropy
bearer for this integration. Keep the bearer on the Untzr backend.

Set `PAPERCLIP_UNTZR_SCOPES` to a JSON array of operator-verified mappings.
Each entry has `subject`, `userId`, `companyId`, `projectId`, `workspaceId`,
`repositoryId` (a string), `repository` (GitHub owner and repository), `ref`
(the configured source ref), and `agentIds`. A subject maps to one Paperclip
user per company. The user must have an active membership and access to the
private project. Match the workspace, repository ID, and agents in
`PAPERCLIP_GITHUB_APP_PROJECTS`. Configure the GitHub App broker to issue repository-scoped read-only checkout
credentials for these repositories.

## Private writing results

The managed Paperclip project-tools bridge offers `submit_untzr_draft_result`
to the assignee of a private Untzr writing child task in standard mode. Send
the draft as Markdown in `body`. The bridge takes the issue and author from
the authenticated run. It saves `untzr-result` through the normal document API
and completes the issue after verifying that the latest revision belongs to
the writer. Retry with the same body if completion was interrupted.

## Profile Settings

Send `subject`, `companyId`, and `projectId` with each action. Derive the
subject from the authenticated Untzr session on the backend.

- `status` returns opaque connection and grant references, provider, method,
  connection status, and Codex sign-in availability.
- `api-key` accepts `provider` (`openai` or `anthropic`) and a write-only
  `apiKey`. For a new managed binding, persist a unique `provisioningId` UUID
  before sending the request. Retry with the same ID and payload. Paperclip
  verifies the key with the provider, stores it encrypted, and returns only
  `connectionId`, `grantId`, and `authorizationGeneration`. A request with
  `provisioningId` creates a new binding. Existing callers can use
  `connectionId` for legacy replacements.
- `disconnect` accepts `provider` and `connectionId` and revokes the personal
  grant. Repeating the same disconnect succeeds. To rotate a managed key,
  revoke its saved connection and provision with a new UUID. Queued runs and
  retries recheck the grant before execution. A new handoff needs a new request
  ID after revocation.
- `codex/start` accepts an optional `connectionId` for replacement. It
  returns an expiring attempt reference. Send that reference as `attempt`
  with the same context and replacement ID to `codex/status`,
  `codex/complete`, or `codex/cancel`. When status includes an OpenAI
  authorization URL and device code, present them only to the session owner.
  The user enters the code on OpenAI's site. Complete the attempt when its
  status is ready.

Enable `PAPERCLIP_UNTZR_CODEX_LOGIN=enabled` only where the operator has
verified eligibility for the native Codex sign-in flow and configured the
trusted local login environment. Use Anthropic API keys for Claude in this
integration. Hosted Claude subscription sign-in requires a separate supported
native flow.

## Dispatch

Send `provider`, `connectionId`, `grantId`, `agentId`, `requestId`, `title`,
and an optional `description` to `launch`. Reuse the same request ID and
payload after an ambiguous response. The response contains the issue ID,
identifier, and opaque authorization generation. Use a new ID for a new
request. Configure isolated Paperclip Runner agents with the matching Codex
or Claude harness for every approved stage.

Publisher launches take `repositoryId`, `workspaceId`, `taskBranch`, and
`startingCommit` from Untzr's approved task assignment. A later stage sends its `predecessorIssueId` with the
same branch, personal grant, and the publisher-verified current commit.
Before launching a follow-up, the trusted publisher verifies the independent
GitHub release and calls `release` with the completed stage's `issueId`, its
`taskBranch`, the `releasedCommit`, and the approved `nextTaskBranch`.
Identical release requests return the saved branch and commit. Launch the
follow-up with `followUp` set to the string `"true"` and use that exact commit
and new branch. The follow-up starts with the original implementer and retains
the original user, grant, project, workspace, and repository.

## Source publication

Untzr-bound runs use the approved read-only checkout during foreground
workspace preparation and worktree refresh. A scoped checkout refusal stops
the fetch. The trusted Untzr publisher holds the write credentials and
derives the destination from its persisted assignment.

During the assigned implementation, save the binary full-index Git diff
from the approved starting commit as a checkout-relative file of at most
1 MiB. Call `submit_untzr_source` through the signed project tool bridge
with that relative path. Paperclip records the exact bytes and the signed
`untzr-source` revision and returns its `revisionId`, `attachmentId`,
`startingCommit`, `sha256`, and `runId`. Repeating the same submission
within the active run returns the existing receipt.

A run that completed the implementation can call `finish_untzr_implementation`
with the receipt's `revisionId` and `sha256`. Paperclip verifies that the
current assignment and latest signed receipt, including its attachment, all
belong to the calling run. Untzr still requires the run to succeed and verifies
the publication and downstream gates independently.

A follow-on review, QA, or correction can use `record_untzr_stage_result`
with a `verdict` and `summary`. The bridge derives the exact commit from the
current authorization and records the run as the author. Independent review
stages finish through that operation. Corrections record their evidence and
then finish with the signed source receipt.

After that run succeeds, call `POST /api/private/untzr/source` with the usual
subject and project context plus `issueId`, `runId`, `revisionId` and the
`startingCommit`, `taskBranch` and `executionWorkspaceId` from Untzr's
trusted assignment. Paperclip checks the
live user, grant, agent and repository scope, the revision's authenticated
run attribution, and the attachment's matching run, agent, issue, company,
size and SHA-256. The response
contains those receipt identifiers, the repository identity, the report, and
`sourceBase64`. The publisher checks the returned identity against its approved
assignment, verifies the decoded bytes and expected starting head, and
publishes only to its approved task ref with an expected-head guard.

Record opaque connection references, task and run IDs, repository and ref,
and the output branch or PR for acceptance. Keep credentials and sign-in
codes out of that evidence.

## Deferred OpenAI assignments

For an opted-in shared API key, send the provisioned connection and grant IDs,
`apiKeyGeneration` from the authorization receipt, and `deferStart: "true"` to
`launch`. Send the same generation to `activate` and check the returned value.
The dynamic assignment broker must confirm all three identifiers for each
authorized stage. Keep the original billing source on retries and review.
A failed or ambiguous activation must stop the caller from trying another source.

To retire a never-started assignment, POST to `/api/private/untzr/cancel-deferred`
with the integration bearer and the original `subject`, `companyId`, `projectId`,
`issueId`, `requestId`, `workspaceId`, `agentId`, `connectionId`, `grantId`,
`authorizationGeneration` and observed `statusVersion`. The server verifies
the stored handoff and checks for run history under lock. Only an untouched
backlog item can be retired. Confirm `id` and `status: "cancelled"` and read
back the original issue before requesting new authorization. This operation
cannot launch work or change the assignment's credentials.
