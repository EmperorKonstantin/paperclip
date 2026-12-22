import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import { companies, heartbeatRuns, type Db } from "@paperclipai/db";
import { projectToolContext } from "../services/project-tool-context.js";
import { callPilotTool, pilotAvailable, pilotTool } from "../services/untzr-pilot-bridge.js";
import { callProjectTool, projectToolDefinitions } from "../services/project-tools.js";
import { callLegacyUntzrTool, legacyUntzrToolDefinitions } from "../services/untzr-project-tools.js";
import { allowsUntzrRunReport, saveUntzrRunReport, UNTZR_RUN_REPORT, untzrRunReportDefinition } from "../services/untzr-run-report.js";
import { saveUntzrRunEvidence, UNTZR_RUN_EVIDENCE, untzrRunEvidenceDefinition } from "../services/untzr-run-evidence.js";
import { assertCompanyAccess } from "./authz.js";
import { forbidden } from "../errors.js";
import type { StorageService } from "../storage/types.js";
import { workspaceCommandSandboxAvailable } from "../services/native-runtime/runner-bridge-tools.js";
import { finishUntzrImplementation, recordUntzrStageResult, runUntzrLocalCheck, submitUntzrSource, UNTZR_FINISH_TOOL, UNTZR_SOURCE_TOOL, UNTZR_STAGE_TOOL, untzrFinishToolDefinition, untzrLocalCheckToolDefinition, untzrSourceToolDefinition, untzrStageToolDefinition } from "../services/untzr-source-handoff.js";
import { untzrExecutionSchema } from "../services/untzr-execution.js";
import { canSubmitUntzrDraft, submitUntzrDraft, untzrDraftResultToolDefinition } from "../services/untzr-draft-result.js";

/** Mounted after actor middleware; connection-scoped tokens cannot authenticate here. */
export function projectToolRoutes(db: Db, storage?: StorageService) {
  const router = Router();
  router.post("/mcp/project-tools", async (req, res) => {
    const context = await projectToolContext(db, req.actor);
    assertCompanyAccess(req, context.run.companyId);
    const { id = null, method, params } = req.body;
    const send = (result: unknown) => res.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return send({ protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "paperclip-project-tools", version: "1" } });
    if (method === "notifications/initialized") return res.status(202).end();
    const execution = untzrExecutionSchema.safeParse(context.issue.untzrExecution);
    const publication = execution.success && context.issue.workMode === "standard" && !context.issue.executionPolicy?.untzrReportOnly
      ? execution.data.publication : undefined;
    const stageAvailable = Boolean(publication?.predecessorIssueId && publication.implementerAgentId);
    const sourceAvailable = Boolean(publication && (!stageAvailable || publication.implementerAgentId === context.run.agentId));
    const approvedInputs = legacyUntzrToolDefinitions(context.run, context.issue);
    const definitions = [
      ...(pilotAvailable(context.issue, context.run.agentId) ? [pilotTool] : []),
      ...approvedInputs,
      ...(approvedInputs.length ? [untzrRunEvidenceDefinition] : []),
      ...(allowsUntzrRunReport(context.issue) ? [untzrRunReportDefinition] : []),
      ...projectToolDefinitions(context.issue.workMode, true),
      ...(canSubmitUntzrDraft(context.issue, context.run.agentId) ? [untzrDraftResultToolDefinition] : []),
      ...(sourceAvailable ? [untzrSourceToolDefinition, untzrFinishToolDefinition] : []),
      ...(stageAvailable ? [untzrStageToolDefinition] : []),
      ...(publication && workspaceCommandSandboxAvailable() ? [untzrLocalCheckToolDefinition] : []),
    ];
    if (method === "tools/list") return send({ tools: definitions });
    if (method !== "tools/call") return res.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    try {
      if (!definitions.some(tool => tool.name === params?.name)) throw forbidden("Tool is unavailable in this mode");
      if (params.name === pilotTool.name) {
        res.set("Cache-Control", "private, no-store");
        const result = await callPilotTool(db, { companyId: context.run.companyId, issueId: context.issue.id,
          agentId: context.run.agentId, runId: context.run.id }, params.arguments);
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      }
      if ([UNTZR_SOURCE_TOOL, UNTZR_FINISH_TOOL, UNTZR_STAGE_TOOL, untzrLocalCheckToolDefinition.name].includes(params.name)) {
        const binding = {
          companyId: context.run.companyId, issueId: context.issue.id, agentId: context.run.agentId, runId: context.run.id,
        };
        const result = params.name === UNTZR_SOURCE_TOOL
          ? await submitUntzrSource(db, binding, params.arguments, storage)
          : params.name === UNTZR_FINISH_TOOL
            ? await finishUntzrImplementation(db, binding, params.arguments)
            : params.name === UNTZR_STAGE_TOOL
              ? await recordUntzrStageResult(db, binding, params.arguments)
              : await runUntzrLocalCheck(db, binding, params.arguments);
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      }
      if (params.name === UNTZR_RUN_REPORT || params.name === UNTZR_RUN_EVIDENCE) {
        const save = params.name === UNTZR_RUN_REPORT ? saveUntzrRunReport : saveUntzrRunEvidence;
        const binding = { companyId: context.run.companyId, issueId: context.issue.id,
          agentId: context.run.agentId, runId: context.run.id };
        try {
          const result = await save(db, binding, params.arguments);
          return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
        } catch (error) {
          // Keep the blocked capability readable after the run process and workspace end.
          await db.update(heartbeatRuns).set({ contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb)
            || '{"untzrResultDeliveryBlocked":true}'::jsonb` }).where(and(
              eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
              eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "running"),
            ));
          throw error;
        }
      }
      if (approvedInputs.some(tool => tool.name === params.name)) {
        res.set("Cache-Control", "private, no-store");
        const result = await callLegacyUntzrTool(db, context.run, context.issue, params.name, params.arguments ?? {});
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      }
      const apiUrl = process.env.PAPERCLIP_API_URL;
      if (!apiUrl) throw new Error("Paperclip API origin is unavailable");
      const token = req.header("authorization")!.replace(/^Bearer\s+/i, "");
      if (params.name === untzrDraftResultToolDefinition.name) {
        const binding = await projectToolContext(db, req.actor, true, "Untzr draft");
        const result = await submitUntzrDraft({
          apiUrl, token, issue: binding.issue, agentId: binding.run.agentId, arguments: params.arguments,
        });
        return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
      }
      const result = await callProjectTool({
        name: params.name, arguments: params.arguments ?? {}, apiUrl,
        token,
        companyId: context.run.companyId, issueId: context.issue.id, agentId: context.run.agentId,
        conversation: Boolean(context.issue.conversationAgentId),
        companyPrefix: params.name === "list_projects" ? (await db.select({ issuePrefix: companies.issuePrefix }).from(companies)
          .where(eq(companies.id, context.run.companyId)))[0]?.issuePrefix : null,
      });
      return send({ content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result });
    } catch (error) {
      return send({ isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Project tool failed" }] });
    }
  });
  return router;
}
