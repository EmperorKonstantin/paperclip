import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import type { Db } from "@paperclipai/db";
import { z } from "zod";
import { forbidden } from "../errors.js";
import { readWorkspaceUploadFile } from "./native-runtime/runner-bridge-tools.js";
import { resolveUntzrRunScope, submitUntzrRunEvidence } from "./native-runtime/untzr-assignment-inputs.js";
import { createRunOutputSecretStore, createRunSecretRedactionRegistry, redactRegisteredSecretValues } from "./run-secret-redaction.js";
import { localWorkspaceRoot } from "./untzr-project-tools.js";

export const UNTZR_RUN_EVIDENCE = "save_untzr_run_evidence";
const MAX_EVIDENCE_BYTES = 4 * 1024 * 1024;
const inputSchema = z.object({
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/),
  summary: z.string().trim().min(1).max(1500),
  path: z.string().min(1).max(1000).optional(),
}).strict();
export const untzrRunEvidenceDefinition = {
  name: UNTZR_RUN_EVIDENCE,
  description: "Save a completed check or private log or screenshot on the Untzr task. Use a stable key for retries and an optional workspace-relative .txt, .png, or .jpg file. Save results before continuing further work. Leave credentials out of images.",
  inputSchema: z.toJSONSchema(inputSchema),
};

type Binding = { companyId: string; issueId: string; agentId: string; runId: string };
const evidenceTypes = new Map([[".txt", "text/plain"], [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"]]);

export async function saveUntzrRunEvidence(db: Db, binding: Binding, raw: unknown) {
  const { key, summary, path } = inputSchema.parse(raw);
  const scope = await resolveUntzrRunScope(db, binding);
  if (!scope) throw forbidden("This run has no approved Untzr assignment.");
  const root = await localWorkspaceRoot(db, scope);
  const outputSecrets = await createRunOutputSecretStore(db).valuesForRun(binding.companyId, binding.runId);
  const secrets = (await createRunSecretRedactionRegistry(db).valuesForRun(binding.companyId, binding.runId, null)).values;
  const redact = (value: string) => redactRegisteredSecretValues(value, [...outputSecrets, ...secrets])
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\s*[:=]\s*)\S+/gi, "$1[REDACTED]");
  let file;
  if (path) {
    const mediaType = evidenceTypes.get(extname(path).toLowerCase());
    const name = basename(path);
    if (!mediaType || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/.test(name)) {
      throw new Error("Evidence must use a .txt, .png, or .jpg filename.");
    }
    const bytes = await readWorkspaceUploadFile(root, path, MAX_EVIDENCE_BYTES);
    const content = mediaType === "text/plain" ? Buffer.from(redact(new TextDecoder("utf-8", { fatal: true }).decode(bytes))) : bytes;
    if (content.length > MAX_EVIDENCE_BYTES) throw new Error("Evidence exceeds 4 MiB after sanitization.");
    file = { name, mediaType, sha256: createHash("sha256").update(content).digest("hex"), data: content.toString("base64") };
  }
  if (await localWorkspaceRoot(db, scope) !== root) throw forbidden("The approved checkout changed before evidence delivery.");
  return submitUntzrRunEvidence(scope, { evidenceKey: key, summary: redact(summary).slice(0, 1500), ...(file ? { file } : {}) });
}
