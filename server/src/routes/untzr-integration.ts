import { createHash, createHmac } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { adapterAuthSessions, agents, connectionGrants, executionWorkspaces, heartbeatRuns, issueCreateIdempotencyKeys, issues, toolConnections, type Db } from "@paperclipai/db";
import { agentHarnessType, aiConnectionMetadataSchema, createAiConnectionSchema } from "@paperclipai/shared";
import { conflict, forbidden, notFound, unauthorized, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { validateAiApiKey } from "../services/ai-api-key-test.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { heartbeatService } from "../services/heartbeat.js";
import { documentService } from "../services/documents.js";
import { untzrSourceReport, UNTZR_SOURCE_MAX_BYTES } from "../services/untzr-source-handoff.js";
import type { StorageService } from "../storage/types.js";
import { issueService } from "../services/issues.js";
import { localAiLoginService } from "../services/local-ai-login.js";
import { supportsLocalAiLogin } from "../services/local-ai-login-policy.js";
import { assertUntzrExecution, authenticateUntzr, resolveUntzrScope, retirementScope, supportsUntzrAssignmentAdapter, untzrExecutionSchema,
  untzrProviderSchema, untzrPublicationSchema, untzrReadOnlySchema, untzrSubjectSchema } from "../services/untzr-execution.js";

const uuid = z.string().uuid();
const context = z.object({ subject: untzrSubjectSchema, companyId: uuid, projectId: uuid }).strict();
const connection = context.extend({ provider: untzrProviderSchema, connectionId: uuid.optional() });
const apiKey = connection.extend({
  apiKey: z.string().trim().min(1).max(32768), provisioningId: uuid.optional(),
}).refine(body => !body.connectionId || !body.provisioningId, {
  message: "New provisioning cannot update an existing connection",
});
const provisioningMarker = z.object({ projectId: uuid, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
const login = context.extend({ connectionId: uuid.optional(), attempt: uuid.optional() });
const handoffRequestId = z.string().min(1).max(160);
const launch = context.extend({
  provider: untzrProviderSchema, connectionId: uuid, grantId: uuid,
  subscriptionGeneration: uuid.optional(),
  apiKeyGeneration: uuid.optional(),
  deferStart: z.literal("true").optional(),
  agentId: uuid, requestId: handoffRequestId,
  title: z.string().trim().min(1).max(240), description: z.string().max(100_000).optional(),
  readOnly: untzrReadOnlySchema.optional(),
  taskBranch: untzrPublicationSchema.shape.taskBranch.optional(),
  startingCommit: untzrPublicationSchema.shape.startingCommit.optional(),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
  workspaceId: uuid.optional(),
  predecessorIssueId: uuid.optional(),
  followUp: z.literal("true").optional(),
}).refine(body => (body.taskBranch === undefined) === (body.startingCommit === undefined) &&
    (body.repositoryId === undefined) === (body.workspaceId === undefined) &&
    (!body.predecessorIssueId || Boolean(body.taskBranch)) && (!body.followUp || Boolean(body.predecessorIssueId)) &&
    (!body.readOnly || Boolean(body.repositoryId && !body.taskBranch && !body.predecessorIssueId)) &&
    (!body.apiKeyGeneration || (body.provider === "openai" && !body.subscriptionGeneration && !!body.deferStart)) &&
    (!body.deferStart || Boolean(body.repositoryId && (body.readOnly || ((body.subscriptionGeneration || body.apiKeyGeneration) && body.taskBranch)))), {
  message: "Publisher launches require the approved repository, workspace, branch and starting commit. Follow-ups also require a predecessor.",
});
const cancelRequest = context.extend({
  issueId: uuid, requestId: handoffRequestId, statusVersion: z.number().int().nonnegative(),
  connectionId: uuid, grantId: uuid, authorizationGeneration: uuid, workspaceId: uuid, agentId: uuid,
});
const activationRequest = context.extend({
  apiKeyGeneration: uuid.optional(),
  issueId: uuid, requestId: handoffRequestId,
  retryCorrection: z.object({
    requestId: uuid, statusVersion: z.number().int().nonnegative(), agentId: uuid, executionWorkspaceId: uuid,
    startingCommit: untzrPublicationSchema.shape.startingCommit,
  }).strict().optional(),
});

const releaseRequest = context.extend({
  issueId: uuid,
  taskBranch: untzrPublicationSchema.shape.taskBranch,
  nextTaskBranch: untzrPublicationSchema.shape.taskBranch,
  releasedCommit: untzrPublicationSchema.shape.startingCommit,
}).refine(body => body.taskBranch !== body.nextTaskBranch, {
  message: "An Untzr follow-up requires a distinct approved task branch",
});

const sourceRequest = context.extend({
  issueId: uuid, runId: uuid, revisionId: uuid,
  taskBranch: untzrPublicationSchema.shape.taskBranch.optional(),
  executionWorkspaceId: uuid.optional(),
  startingCommit: untzrPublicationSchema.shape.startingCommit,
});


function handoffKey(subject: string, projectId: string, requestId: string) {
  return `untzr:${createHash("sha256").update(JSON.stringify([subject, projectId, requestId])).digest("hex")}`;
}

export function untzrIntegrationRoutes(db: Db, storage: StorageService, options: Parameters<typeof supportsLocalAiLogin>[0]) {
  const router = Router();
  const heartbeat = heartbeatService(db);
  const service = aiConnectionService(db);
  const local = localAiLoginService(db);
  const key = (req: { get(name: string): string | undefined }) => req.get("authorization")?.match(/^Bearer ([A-Za-z0-9._~-]{32,1024})$/)?.[1];
  router.use((req, res, next) => {
    if (!process.env.PAPERCLIP_UNTZR_INTEGRATION_KEY_SHA256) return next(notFound());
    if (!authenticateUntzr(key(req))) return next(unauthorized());
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.post("/status", validate(context), async (req, res) => {
    const { companyId, userId } = await resolveScope(context.parse(req.body));
    const accounts = await service.list(companyId, userId);
    const personal = accounts.filter(row => row.ownership === "personal" && row.ownerUserId === userId && !row.routing &&
      (row.provider === "openai" || (row.provider === "anthropic" && row.method === "api_key")));
    const personalGrantIds = personal.map(row => row.grantId);
    const grants = personalGrantIds.length ? await db.select({ id: connectionGrants.id, tenant: connectionGrants.providerTenant })
      .from(connectionGrants).where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.subjectUserId, userId),
        eq(connectionGrants.kind, "user"), inArray(connectionGrants.id, personalGrantIds))) : [];
    const generations = new Map(grants.map(grant => [grant.id, grant.tenant?.authorizationGeneration ?? grant.id]));
    res.json({ codexSignInAvailable: codexEnabled(), connections: personal.map(row => ({
      connectionId: row.id, grantId: row.grantId, provider: row.provider, method: row.method, status: row.status,
      authorizationGeneration: generations.get(row.grantId),
      ...(row.method === "subscription" ? { isDefault: row.isDefault } : {}),
    })) });
  });

  router.post("/api-key", validate(apiKey), async (req, res) => {
    const body = apiKey.parse(req.body);
    const { companyId, userId } = await resolveScope(body);
    const input = createAiConnectionSchema.parse({ ownership: "personal", name: `Untzr ${body.provider}`,
      method: "api_key", provider: body.provider, apiKey: body.apiKey, connectionId: body.connectionId });
    const startedAt = new Date();
    if (!body.provisioningId) {
      await validateAiApiKey(body.provider, body.apiKey);
      res.status(201).json(await service.save(companyId, userId, input, body.apiKey, undefined, startedAt));
      return;
    }
    const id = body.provisioningId;
    const integrationKey = key(req);
    if (!integrationKey) throw unauthorized();
    const fingerprint = createHmac("sha256", integrationKey)
      .update(JSON.stringify([body.subject, companyId, body.projectId, body.provider, id, body.apiKey]))
      .digest("hex");
    async function replay() {
      const [saved] = await db.select({
        config: toolConnections.config, enabled: toolConnections.enabled, connectionStatus: toolConnections.status,
        companyId: toolConnections.companyId, purpose: toolConnections.connectionPurpose,
        grantId: connectionGrants.id, grantStatus: connectionGrants.status, revokedAt: connectionGrants.revokedAt,
        providerTenant: connectionGrants.providerTenant,
      }).from(toolConnections).leftJoin(connectionGrants, and(eq(connectionGrants.companyId, companyId),
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.kind, "user"),
        eq(connectionGrants.subjectUserId, userId))).where(eq(toolConnections.id, id));
      if (!saved) return null;
      if (saved.companyId !== companyId || saved.purpose !== "ai" || !saved.grantId)
        throw conflict("This Untzr provisioning request cannot be replayed");
      const marker = provisioningMarker.safeParse(saved.config.untzrApiKeyProvisioning);
      const metadata = aiConnectionMetadataSchema.safeParse(saved.config.ai);
      if (!marker.success || marker.data.projectId !== body.projectId || marker.data.fingerprint !== fingerprint ||
          !metadata.success || metadata.data.provider !== body.provider || metadata.data.method !== "api_key" ||
          !saved.enabled || saved.connectionStatus !== "active" || saved.grantStatus !== "active" || saved.revokedAt) {
        throw conflict("This Untzr provisioning request cannot be replayed");
      }
      return { connectionId: id, grantId: saved.grantId,
        authorizationGeneration: saved.providerTenant?.authorizationGeneration ?? saved.grantId };
    }
    let binding = await replay();
    if (!binding) {
      await validateAiApiKey(body.provider, body.apiKey);
      try {
        const saved = await service.save(companyId, userId, input, body.apiKey, undefined, startedAt,
          undefined, undefined, { id, projectId: body.projectId, fingerprint });
        binding = { ...saved, authorizationGeneration: saved.grantId };
      } catch (error) {
        // A concurrently accepted request may win the globally unique connection ID.
        binding = await replay();
        if (!binding) throw error;
      }
    }
    res.status(201).json(binding);
  });

  router.post("/disconnect", validate(connection.required({ connectionId: true })), async (req, res) => {
    const body = connection.required({ connectionId: true }).parse(req.body);
    const { companyId, userId } = await resolveScope(body);
    await db.transaction(async tx => {
      const [account] = await tx.select({ connection: toolConnections, grant: connectionGrants }).from(toolConnections)
        .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, companyId),
          eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.kind, "user"),
          eq(connectionGrants.subjectUserId, userId)))
        .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, body.connectionId),
          eq(toolConnections.connectionPurpose, "ai"))).for("update");
      const metadata = aiConnectionMetadataSchema.safeParse(account?.connection.config.ai);
      if (!account || !metadata.success || metadata.data.provider !== body.provider || metadata.data.routing)
        throw notFound("Personal connection not found");
      if (account.grant.status === "revoked") return;
      const revokedAt = new Date();
      await tx.update(connectionGrants).set({ status: "revoked", revokedAt, updatedAt: revokedAt })
        .where(and(eq(connectionGrants.companyId, companyId), eq(connectionGrants.id, account.grant.id)));
      await logActivity(tx as unknown as Db, { companyId, actorType: "user", actorId: userId,
        action: "untzr.ai_connection_disconnected", entityType: "connection_grant", entityId: account.grant.id });
    });
    res.json({ disconnected: true });
  });

  function codexEnabled() {
    return process.env.PAPERCLIP_UNTZR_CODEX_LOGIN === "enabled" && supportsLocalAiLogin(options);
  }
  function requireCodex() {
    if (!codexEnabled()) throw unprocessable("Codex sign-in is unavailable for this deployment. Use an OpenAI API key.");
  }
  function resolveScope(body: z.infer<typeof context>) {
    return resolveUntzrScope(db, body.subject, body.companyId, body.projectId);
  }
  async function issuedScope(body: z.infer<typeof context> & { issueId: string }, retire = false) {
    const [row] = await db.select({ execution: issues.untzrExecution }).from(issues)
      .where(and(eq(issues.companyId, body.companyId), eq(issues.projectId, body.projectId), eq(issues.id, body.issueId)));
    if (!row) throw notFound("Untzr handoff not found");
    const binding = untzrExecutionSchema.safeParse(row.execution);
    if (!binding.success || binding.data.subject !== body.subject || binding.data.companyId !== body.companyId ||
        binding.data.projectId !== body.projectId) throw forbidden("No matching Untzr handoff");
    return retire ? retirementScope(db, binding.data)
      : resolveUntzrScope(db, body.subject, body.companyId, body.projectId, process.env, binding.data);
  }
  function loginScope(body: z.infer<typeof login>, userId: string) {
    return createHash("sha256").update(JSON.stringify([
      body.subject, body.companyId, body.projectId, userId, body.connectionId ?? null,
    ])).digest("hex");
  }
  const loginIntent = (connectionId?: string) => ({
    provider: "openai" as const, method: "subscription" as const, name: "Untzr Codex",
    ownership: "personal" as const, agentIds: [], allAgents: false, connectionId,
  });
  router.post("/codex/start", validate(login.omit({ attempt: true })), async (req, res) => {
    requireCodex();
    const body = login.omit({ attempt: true }).parse(req.body);
    const { companyId, userId } = await resolveScope(body);
    const attempt = await local.start(companyId, userId, loginIntent(body.connectionId),
      false, undefined, loginScope(body, userId));
    res.status(201).json({ attempt: attempt.sessionId, expiresAt: attempt.expiresAt });
  });
  const codexAttempt = login.required({ attempt: true });
  const codexCommand = (command: "status" | "complete" | "cancel") => async (req: Request, res: Response) => {
    requireCodex();
    const body = codexAttempt.parse(req.body);
    const { companyId, userId } = await resolveScope(body);
    const id = body.attempt;
    const [session] = await db.select({ id: adapterAuthSessions.id }).from(adapterAuthSessions)
      .where(and(eq(adapterAuthSessions.id, id), eq(adapterAuthSessions.companyId, companyId),
        eq(adapterAuthSessions.startedByUserId, userId), eq(adapterAuthSessions.integrationScope, loginScope(body, userId))));
    if (!session) throw forbidden("The Codex sign-in attempt is outside this request's scope");
    const intent = loginIntent(body.connectionId);
    const scope = loginScope(body, userId);
    if (command === "complete") {
      res.status(201).json(await local.complete(companyId, userId, id, intent, undefined, scope));
    } else if (command === "cancel") {
      await local.cancel(companyId, userId, id, undefined, scope);
      res.json({ cancelled: true });
    } else {
      const result = await local.check(companyId, userId, intent, id, scope);
      if (result.status !== "sign_in_required") {
        res.json({ status: result.status });
        return;
      }
      const authorizationUrl = result.authorizationUrl && new URL(result.authorizationUrl);
      if (authorizationUrl && (authorizationUrl.origin !== "https://auth.openai.com" ||
          authorizationUrl.username || authorizationUrl.password)) throw unprocessable("Invalid Codex sign-in destination");
      res.json({ status: result.status, authorizationUrl: authorizationUrl || undefined, code: result.code });
    }
  };
  router.post("/codex/status", validate(codexAttempt), codexCommand("status"));
  router.post("/codex/complete", validate(codexAttempt), codexCommand("complete"));
  router.post("/codex/cancel", validate(codexAttempt), codexCommand("cancel"));

  router.post("/release", validate(releaseRequest), async (req, res) => {
    const body = releaseRequest.parse(req.body);
    const scope = await issuedScope(body);
    // The trusted Untzr publisher attests the independently verified GitHub release.
    // A completed stage and its checkout SHA alone grant no cross-cycle authority.
    const nextCycle = { taskBranch: body.nextTaskBranch, startingCommit: body.releasedCommit, releasedIssueId: body.issueId };
    await db.transaction(async tx => {
      const [issue] = await tx.select({ status: issues.status, untzrExecution: issues.untzrExecution })
        .from(issues).where(and(eq(issues.companyId, scope.companyId), eq(issues.projectId, scope.projectId),
          eq(issues.projectWorkspaceId, scope.workspaceId), eq(issues.id, body.issueId))).for("update");
      const parsed = untzrExecutionSchema.safeParse(issue?.untzrExecution);
      const publication = parsed.success ? parsed.data.publication : undefined;
      if (issue?.status !== "done" || !parsed.success || !publication?.predecessorIssueId ||
          parsed.data.subject !== scope.subject || parsed.data.userId !== scope.userId ||
          parsed.data.repositoryId !== scope.repositoryId || parsed.data.repository !== scope.repository ||
          parsed.data.ref !== scope.ref || publication.taskBranch !== body.taskBranch) {
        throw forbidden("The released stage is outside the approved Untzr scope");
      }
      if (publication.nextCycle) {
        if (publication.nextCycle.taskBranch !== nextCycle.taskBranch ||
            publication.nextCycle.startingCommit !== nextCycle.startingCommit ||
            (publication.nextCycle.releasedIssueId && publication.nextCycle.releasedIssueId !== body.issueId))
          throw conflict("This Untzr release already authorizes another follow-up");
        if (publication.nextCycle.releasedIssueId === body.issueId) return;
      }
      await tx.update(issues).set({
        untzrExecution: { ...parsed.data, publication: { ...publication, nextCycle } },
      }).where(and(eq(issues.companyId, scope.companyId), eq(issues.id, body.issueId)));
    });
    res.json({ issueId: body.issueId, taskBranch: nextCycle.taskBranch, startingCommit: nextCycle.startingCommit });
  });

  router.post("/launch", validate(launch), async (req, res) => {
    const body = launch.parse(req.body);
    const { agentIds, ...scope } = await resolveUntzrScope(db, body.subject, body.companyId, body.projectId, process.env, body);
    const companyId = scope.companyId;
    if ((body.repositoryId && body.repositoryId !== scope.repositoryId) ||
        (body.workspaceId && body.workspaceId !== scope.workspaceId))
      throw forbidden("The approved Untzr launch repository or workspace changed");
    if (!agentIds.includes(body.agentId)) throw forbidden("The selected agent is outside the approved Untzr scope");
    const approvedAgents = await db.select().from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds)));
    const harness = body.provider === "openai" ? "codex_local" : "claude_local";
    const stageAgents = approvedAgents.filter(agent => supportsUntzrAssignmentAdapter(agent.adapterType, Boolean(body.deferStart)) &&
      agentHarnessType(agent.adapterType, agent.adapterConfig) === harness);
    if (!stageAgents.some(agent => agent.id === body.agentId))
      throw forbidden("The selected agent cannot run this Untzr provider");
    const predecessor = body.predecessorIssueId ? await db.select({
      status: issues.status, untzrExecution: issues.untzrExecution,
    }).from(issues).where(and(eq(issues.companyId, companyId), eq(issues.projectId, scope.projectId),
      eq(issues.projectWorkspaceId, scope.workspaceId), eq(issues.id, body.predecessorIssueId)))
      .then(rows => rows[0]) : null;
    const prior = predecessor?.untzrExecution ? untzrExecutionSchema.parse(predecessor.untzrExecution) : null;
    const priorPublication = prior?.publication;
    const branchMatches = body.followUp
      ? priorPublication?.nextCycle?.releasedIssueId === body.predecessorIssueId &&
        priorPublication?.nextCycle?.taskBranch === body.taskBranch &&
        priorPublication?.nextCycle?.startingCommit === body.startingCommit &&
        priorPublication?.implementerAgentId === body.agentId
      : priorPublication?.taskBranch === body.taskBranch;
    if (body.predecessorIssueId && (predecessor?.status !== "done" || !prior?.publication ||
        prior.subject !== scope.subject || prior.userId !== scope.userId ||
        prior.repositoryId !== scope.repositoryId || prior.repository !== scope.repository || prior.ref !== scope.ref ||
        prior.provider !== body.provider || prior.connectionId !== body.connectionId || prior.grantId !== body.grantId ||
        !branchMatches || !prior.stageAgents[body.agentId])) {
      throw forbidden("The stage does not match the approved Untzr predecessor and grant");
    }
    const [grant] = await db.select({ config: toolConnections.config, providerTenant: connectionGrants.providerTenant }).from(toolConnections)
      .innerJoin(connectionGrants, and(eq(connectionGrants.companyId, companyId),
        eq(connectionGrants.connectionId, toolConnections.id), eq(connectionGrants.id, body.grantId),
        eq(connectionGrants.subjectUserId, scope.userId), eq(connectionGrants.kind, "user")))
      .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, body.connectionId),
        eq(toolConnections.connectionPurpose, "ai")));
    const metadata = aiConnectionMetadataSchema.safeParse(grant?.config.ai);
    if (!metadata.success || metadata.data.provider !== body.provider ||
        (body.apiKeyGeneration && (metadata.data.method !== "api_key" ||
          !provisioningMarker.safeParse(grant?.config.untzrApiKeyProvisioning).success ||
          (grant?.providerTenant?.authorizationGeneration ?? body.grantId) !== body.apiKeyGeneration)) ||
        (body.subscriptionGeneration && (metadata.data.method !== "subscription" ||
          (grant?.providerTenant?.authorizationGeneration ?? body.grantId) !== body.subscriptionGeneration)) ||
        (prior && (prior.apiKeyGeneration !== body.apiKeyGeneration || prior.authorizationGeneration !== grant?.providerTenant?.authorizationGeneration ||
          prior.method !== metadata.data.method))) {
      throw forbidden("Choose an approved personal AI connection");
    }
    const parsed = untzrExecutionSchema.safeParse({ ...scope, provider: body.provider, method: metadata.data.method,
      connectionId: body.connectionId, grantId: body.grantId, authorizationGeneration: grant?.providerTenant?.authorizationGeneration,
      apiKeyGeneration: body.apiKeyGeneration, readOnly: body.readOnly,
      publication: body.taskBranch ? {
        taskBranch: body.taskBranch, startingCommit: body.startingCommit, predecessorIssueId: body.predecessorIssueId,
        implementerAgentId: prior ? priorPublication?.implementerAgentId : body.agentId,
      } : undefined,
      stageAgents: Object.fromEntries(stageAgents.filter(agent => !prior || prior.stageAgents[agent.id]).map(agent => [
        agent.id, { adapter: agent.adapterType, harness: agentHarnessType(agent.adapterType, agent.adapterConfig) },
      ])), });
    if (!parsed.success) throw forbidden("The approved Untzr agents or connection method are incompatible");
    const execution = parsed.data;
    for (const agent of stageAgents.filter(agent => execution.stageAgents[agent.id])) {
      await assertUntzrExecution(db, execution, { ...scope, agentId: agent.id, adapter: agent.adapterType, config: agent.adapterConfig });
    }
    const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const handoffId = handoffKey(scope.subject, scope.projectId, body.requestId);
    const fingerprint = digest(body);
    const { repositoryId: _repositoryId, workspaceId: _workspaceId, ...legacyBody } = body;
    const legacyFingerprint = body.taskBranch ? digest(legacyBody) : undefined;
    const issue = await db.transaction(async tx => {
      let reused = false;
      const row = await issueService(db).create(companyId, {
        projectId: scope.projectId, projectWorkspaceId: scope.workspaceId, assigneeAgentId: body.agentId,
        responsibleUserId: scope.userId, trustExplicitResponsibleUserId: true, createdByUserId: scope.userId,
        title: body.title, description: body.description, status: body.deferStart ? "backlog" : "todo", untzrExecution: execution,
        ...(body.readOnly ? { executionPolicy: { unattended: true, untzrReportOnly: true } } : {}),
        workspaceSelection: { kind: "configured_source", projectWorkspaceId: scope.workspaceId, mode: "managed_isolated" },
        workspaceSelectionActor: { type: "board", source: "session", userId: scope.userId, isInstanceAdmin: false },
        idempotencyKey: handoffId, originFingerprint: fingerprint, onDeduplicated: () => { reused = true; },
        assertCanCreateIssue: () => {
          if ((body.taskBranch || body.readOnly) && !body.repositoryId)
            throw unprocessable("Publisher launches require the approved repository and workspace");
        },
        assertCanReuseIssue: async item => {
          const pinned = untzrExecutionSchema.safeParse(item.untzrExecution);
          if ((item.originFingerprint !== fingerprint && item.originFingerprint !== legacyFingerprint) ||
              !pinned.success || item.companyId !== companyId || item.projectId !== scope.projectId ||
              item.projectWorkspaceId !== scope.workspaceId || pinned.data.companyId !== companyId ||
              pinned.data.projectId !== scope.projectId || pinned.data.workspaceId !== scope.workspaceId ||
              pinned.data.subject !== scope.subject || pinned.data.userId !== scope.userId ||
              pinned.data.repositoryId !== scope.repositoryId || pinned.data.repository !== scope.repository ||
              pinned.data.ref !== scope.ref || pinned.data.provider !== body.provider ||
              pinned.data.connectionId !== body.connectionId || pinned.data.grantId !== body.grantId ||
              pinned.data.method !== execution.method || pinned.data.apiKeyGeneration !== execution.apiKeyGeneration ||
              pinned.data.authorizationGeneration !== execution.authorizationGeneration ||
              pinned.data.readOnly?.purpose !== execution.readOnly?.purpose ||
              pinned.data.readOnly?.commit !== execution.readOnly?.commit ||
              pinned.data.publication?.taskBranch !== execution.publication?.taskBranch ||
              pinned.data.publication?.startingCommit !== execution.publication?.startingCommit ||
              pinned.data.publication?.predecessorIssueId !== execution.publication?.predecessorIssueId ||
              pinned.data.publication?.implementerAgentId !== execution.publication?.implementerAgentId ||
              !pinned.data.stageAgents[body.agentId]) {
            throw conflict("This Untzr request ID already identifies another handoff");
          }
        },
      }, tx);
      if (!reused) await logActivity(tx as unknown as Db, { companyId, actorType: "user", actorId: scope.userId,
        action: "untzr.handoff_created", entityType: "issue", entityId: row.id,
        details: { projectId: scope.projectId, repository: scope.repository, connectionId: body.connectionId } });
      return row;
    });
    if (!body.deferStart) await heartbeat.wakeup(body.agentId, { source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: issue.id }, contextSnapshot: { issueId: issue.id }, idempotencyKey: handoffId,
      requestedByActorType: "user", requestedByActorId: scope.userId });
    const pinned = untzrExecutionSchema.parse(issue.untzrExecution);
    res.status(202).json({ issueId: issue.id, identifier: issue.identifier,
      authorizationGeneration: pinned.authorizationGeneration ?? pinned.grantId });
  });

  // A revoked grant must still be retireable, but never authorize a new run.
  // Bind the old receipt and serialize cancellation against activation and first run insertion.
  router.post("/cancel-deferred", validate(cancelRequest), async (req, res) => {
    const body = cancelRequest.parse(req.body);
    const scope = await issuedScope(body, true);
    const key = handoffKey(body.subject, body.projectId, body.requestId);
    await db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '2s'`);
      await tx.execute(sql`lock table heartbeat_runs in share mode`);
      const [row] = await tx.select({ issue: issues }).from(issues)
        .innerJoin(issueCreateIdempotencyKeys, and(eq(issueCreateIdempotencyKeys.issueId, issues.id),
          eq(issueCreateIdempotencyKeys.companyId, scope.companyId), eq(issueCreateIdempotencyKeys.idempotencyKey, key)))
        .where(and(eq(issues.id, body.issueId), eq(issues.companyId, scope.companyId),
          eq(issues.projectId, scope.projectId), eq(issues.projectWorkspaceId, scope.workspaceId),
          eq(issues.responsibleUserId, scope.userId))).for("update", { of: issues });
      const issue = row?.issue;
      const saved = untzrExecutionSchema.safeParse(issue?.untzrExecution);
      if (!issue || !saved.success || saved.data.provider !== "openai" ||
          saved.data.subject !== scope.subject || saved.data.userId !== scope.userId ||
          saved.data.companyId !== scope.companyId || saved.data.projectId !== scope.projectId ||
          saved.data.repositoryId !== scope.repositoryId || saved.data.repository !== scope.repository ||
          saved.data.workspaceId !== scope.workspaceId || body.workspaceId !== scope.workspaceId ||
          saved.data.ref !== scope.ref || saved.data.connectionId !== body.connectionId ||
          saved.data.grantId !== body.grantId || (saved.data.authorizationGeneration ?? saved.data.grantId) !== body.authorizationGeneration ||
          (saved.data.method === "api_key" && saved.data.apiKeyGeneration !== body.authorizationGeneration) ||
          issue.assigneeAgentId !== body.agentId || !saved.data.stageAgents[body.agentId] || issue.assigneeUserId)
        throw forbidden("The original deferred assignment does not match the approved scope");
      if (issue.status !== "backlog" || issue.statusVersion !== body.statusVersion || issue.startedAt ||
          issue.checkoutRunId || issue.executionRunId) throw conflict("The deferred assignment changed");
      const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, scope.companyId), or(eq(heartbeatRuns.issueId, issue.id),
          eq(heartbeatRuns.nativeIssueId, issue.id), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`))).limit(1);
      if (run) throw conflict("The deferred assignment already has run history");
      const nested = tx as unknown as Db;
      const result = await issueService(nested).update(issue.id, { status: "cancelled", companyGuard: scope.companyId,
        actorUserId: scope.userId, expectedExecutionLock: { executionRunId: null, checkoutRunId: null } });
      if (result?.status !== "cancelled") throw conflict("The deferred assignment could not be cancelled");
      await logActivity(nested, { companyId: scope.companyId, actorType: "user", actorId: scope.userId,
        action: "untzr.deferred_cancelled", entityType: "issue", entityId: issue.id, details: { projectId: scope.projectId } });
    });
    res.json({ id: body.issueId, status: "cancelled" });
  });
  router.post("/activate", validate(activationRequest), async (req, res) => {
    const body = activationRequest.parse(req.body);
    const scope = await issuedScope(body);
    const handoffId = handoffKey(body.subject, body.projectId, body.requestId);
    const [row] = await db.select({ execution: issues.untzrExecution, status: issues.status,
      statusVersion: issues.statusVersion, agent: agents, executionWorkspaceId: issues.executionWorkspaceId,
      executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
      .from(issues)
      .innerJoin(issueCreateIdempotencyKeys, and(eq(issueCreateIdempotencyKeys.issueId, issues.id),
        eq(issueCreateIdempotencyKeys.companyId, scope.companyId), eq(issueCreateIdempotencyKeys.idempotencyKey, handoffId)))
      .innerJoin(agents, and(eq(agents.id, issues.assigneeAgentId), eq(agents.companyId, scope.companyId)))
      .where(and(eq(issues.id, body.issueId), eq(issues.companyId, scope.companyId), eq(issues.projectId, scope.projectId),
        eq(issues.projectWorkspaceId, scope.workspaceId), eq(issues.responsibleUserId, scope.userId)));
    const execution = untzrExecutionSchema.safeParse(row?.execution);
    if (!row || !execution.success || execution.data.subject !== scope.subject ||
        execution.data.apiKeyGeneration !== body.apiKeyGeneration ||
        (execution.data.method !== "subscription" && !execution.data.readOnly && !body.apiKeyGeneration)) {
      throw forbidden("The issue does not match the approved Codex assignment");
    }
    await assertUntzrExecution(db, execution.data, { ...scope, agentId: row.agent.id,
      adapter: row.agent.adapterType, config: row.agent.adapterConfig });
    if (row.status === "cancelled") throw conflict("This assignment has been retired");
    const retry = body.retryCorrection;
    if (retry) {
      const publication = execution.data.publication;
      if (!publication?.predecessorIssueId || publication.implementerAgentId !== row.agent.id ||
          publication.startingCommit !== retry.startingCommit || retry.agentId !== row.agent.id ||
          row.executionWorkspaceId !== retry.executionWorkspaceId) {
        throw forbidden("The retry does not match the approved correction checkout.");
      }
      const [workspace] = await db.select({ id: executionWorkspaces.id }).from(executionWorkspaces).where(and(
        eq(executionWorkspaces.id, retry.executionWorkspaceId), eq(executionWorkspaces.companyId, scope.companyId),
        eq(executionWorkspaces.projectId, scope.projectId), eq(executionWorkspaces.projectWorkspaceId, scope.workspaceId),
        eq(executionWorkspaces.sourceIssueId, body.issueId), eq(executionWorkspaces.status, "active"),
      ));
      if (!workspace || row.executionRunId || row.checkoutRunId) {
        throw conflict("The correction checkout is unavailable or still has an active execution.");
      }
      if (row.status === "done" && row.statusVersion === retry.statusVersion) {
        await issueService(db).update(body.issueId, { status: "todo", companyGuard: scope.companyId,
          actorUserId: scope.userId, expectedStatusVersion: retry.statusVersion, expectedCompletedAssignee: row.agent.id,
          expectedExecutionLock: { executionRunId: null, checkoutRunId: null } });
      } else if (row.status !== "todo" || row.statusVersion !== retry.statusVersion + 1) {
        throw conflict("The approved correction status changed before retry.");
      }
    } else if (row.status === "backlog") {
      await issueService(db).update(body.issueId, { status: "todo", companyGuard: scope.companyId,
        actorUserId: scope.userId, expectedStatusVersion: row.statusVersion });
    }
    if (retry || row.status === "backlog" || row.status === "todo") await heartbeat.wakeup(row.agent.id, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: body.issueId },
      contextSnapshot: { issueId: body.issueId, ...(retry ? {
        executionWorkspaceId: retry.executionWorkspaceId, forceFreshSession: true,
      } : {}) },
      ...(retry ? { manualUserWake: true, allowRunCoalescing: false } : {}),
      idempotencyKey: retry ? handoffKey(body.subject, body.projectId, "correction-retry:" + retry.requestId) : handoffId,
      requestedByActorType: "user", requestedByActorId: scope.userId,
    });
    res.json({ issueId: body.issueId, apiKeyGeneration: body.apiKeyGeneration, ...(retry ? { executionWorkspaceId: retry.executionWorkspaceId } : {}) });
  });
  router.post("/source", validate(sourceRequest), async (req, res) => {
    const body = sourceRequest.parse(req.body);
    const scope = await issuedScope(body);
    const [issue] = await db.select({
      id: issues.id, projectId: issues.projectId, projectWorkspaceId: issues.projectWorkspaceId,
      status: issues.status, untzrExecution: issues.untzrExecution,
      executionWorkspaceId: issues.executionWorkspaceId, assigneeAgentId: issues.assigneeAgentId,
    }).from(issues).where(and(eq(issues.companyId, scope.companyId), eq(issues.projectId, scope.projectId),
      eq(issues.id, body.issueId)));
    if (!issue ||
        issue.status === "cancelled" || !issue.untzrExecution) throw notFound("Untzr source issue not found");
    const execution = untzrExecutionSchema.parse(issue.untzrExecution);
    if (execution.subject !== scope.subject || execution.userId !== scope.userId)
      throw forbidden("Untzr source belongs to another user");
    if (execution.publication && execution.publication.startingCommit !== body.startingCommit)
      throw conflict("Untzr source is outside the approved starting commit");

    if ((body.taskBranch !== undefined || body.executionWorkspaceId !== undefined) &&
        (!execution.publication || execution.publication.taskBranch !== body.taskBranch ||
         !issue.executionWorkspaceId || issue.executionWorkspaceId !== body.executionWorkspaceId)) {
      throw conflict("Untzr source is outside the approved task branch or execution workspace");
    }

    const [source] = await db.select({
      contextSnapshot: heartbeatRuns.contextSnapshot,
      runId: heartbeatRuns.id, issueId: heartbeatRuns.issueId, nativeIssueId: heartbeatRuns.nativeIssueId,
      agentId: agents.id, adapter: agents.adapterType, config: agents.adapterConfig,
    }).from(heartbeatRuns)
      .innerJoin(agents, and(eq(agents.companyId, scope.companyId), eq(agents.id, heartbeatRuns.agentId)))
      .where(and(eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.id, body.runId),
        eq(heartbeatRuns.status, "succeeded"), eq(heartbeatRuns.responsibleUserId, scope.userId)));
    if (!source || (source.issueId ?? source.nativeIssueId) !== issue.id ||
        (source.issueId && source.nativeIssueId && source.nativeIssueId !== issue.id))
      throw forbidden("Untzr source requires the successful task run");
    const executionWorkspaceId = source.contextSnapshot?.executionWorkspaceId;
    if (body.executionWorkspaceId !== undefined &&
        (executionWorkspaceId !== body.executionWorkspaceId || source.agentId !== issue.assigneeAgentId)) {
      throw forbidden("Untzr source requires the assigned agent and execution workspace");
    }
    await assertUntzrExecution(db, execution, {
      companyId: scope.companyId, projectId: issue.projectId, workspaceId: issue.projectWorkspaceId,
      agentId: source.agentId, adapter: source.adapter, config: source.config,
    });

    const revision = await documentService(db).getIssueDocumentRevision(issue.id, "untzr-source", body.revisionId, { requireSignedUntzrSource: true });
    if (!revision || revision.companyId !== scope.companyId || revision.createdByRunId !== source.runId ||
        revision.createdByAgentId !== source.agentId || revision.createdByUserId)
      throw forbidden("Untzr source requires a report from the authenticated task run");
    let report: z.infer<typeof untzrSourceReport>;
    try {
      report = untzrSourceReport.parse(JSON.parse(revision.body));
    } catch {
      throw unprocessable("Invalid Untzr source report");
    }
    if (report.startingCommit !== body.startingCommit) throw conflict("Untzr source starting commit changed");

    const attachment = await issueService(db).getAttachmentById(report.attachmentId, { requireSignedUntzrSource: true });
    if (!attachment || attachment.companyId !== scope.companyId || attachment.issueId !== issue.id ||
        attachment.originatingRunId !== source.runId ||
        attachment.createdByAgentId !== source.agentId || attachment.createdByUserId !== null ||
        attachment.sha256 !== report.sha256 || attachment.byteSize < 1 || attachment.byteSize > UNTZR_SOURCE_MAX_BYTES)
      throw forbidden("Untzr source attachment does not match the bounded report");

    const signal = AbortSignal.timeout(10_000);
    const { stream } = await storage.getObject(scope.companyId, attachment.objectKey, { signal });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > attachment.byteSize) throw conflict("Untzr source attachment size changed");
      chunks.push(bytes);
    }
    const bytes = Buffer.concat(chunks, size);
    if (size !== attachment.byteSize || createHash("sha256").update(bytes).digest("hex") !== report.sha256)
      throw conflict("Untzr source attachment integrity check failed");
    res.json({ issueId: issue.id, runId: source.runId, revisionId: revision.id,
      repositoryId: execution.repositoryId, repository: execution.repository,
      taskBranch: execution.publication?.taskBranch, executionWorkspaceId,
      authorizationGeneration: execution.authorizationGeneration ?? execution.grantId,
      ...report, sourceBase64: bytes.toString("base64") });
  });
  return router;
}
