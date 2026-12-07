import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeBuildInputsDigest } from "../packages/paperclip-runner/scripts/build-inputs.mjs";

const releaseBranches = new Map([
  ["paperclipai/paperclip", "master"],
  ["EmperorKonstantin/paperclip", "untzr"],
]);

export function macRuntimeInputsDigest(root) {
  const hash = createHash("sha256").update(computeBuildInputsDigest(root).digest);
  for (const file of [".github/workflows/macos-runner-runtime.yml", "scripts/macos-runner-runtime.mjs", "scripts/macos-runner-runtime-cache.mjs"]) {
    hash.update(`\0${file}\0`).update(readFileSync(resolve(root, file)));
  }
  return `sha256:${hash.digest("hex")}`;
}

export function isTrustedMacRuntimeProducer(run, repository) {
  const branch = releaseBranches.get(repository);
  return Boolean(branch) && run?.repository?.full_name === repository && run.path === ".github/workflows/docker.yml"
    && run.event === "push" && run.head_branch === branch && run.conclusion === "success"
    && /^[a-f0-9]{40}$/.test(run.head_sha ?? "");
}

export async function findMacRuntimeArtifact({ digest, repository, token, fetchImpl = fetch }) {
  if (!token || !releaseBranches.has(repository)) return null;
  const name = `macos-runner-runtime-${digest.slice(7)}`;
  const get = async path => {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw Error(`Runtime artifact lookup failed: ${response.status}`);
    return response.json();
  };
  const result = await get(`actions/artifacts?name=${name}&per_page=20`);
  for (const artifact of (result.artifacts ?? []).filter(item => item.name === name && !item.expired).slice(0, 4)) {
    const runId = artifact.workflow_run?.id;
    if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(artifact.id)
      || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? "")) continue;
    const run = await get(`actions/runs/${runId}`);
    if (run?.id === runId && isTrustedMacRuntimeProducer(run, repository)) {
      return { runId, artifactId: artifact.id };
    }
  }
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const digest = macRuntimeInputsDigest(root);
  const name = `macos-runner-runtime-${digest.slice(7)}`;
  let cached;
  try { cached = await findMacRuntimeArtifact({ digest, repository: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN }); }
  catch { process.stderr.write("No verified runtime artifact could be reused; building it from source.\n"); }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `digest=${digest}\nartifact_name=${name}\nrun_id=${cached?.runId ?? ""}\nartifact_id=${cached?.artifactId ?? ""}\n`);
  console.log(JSON.stringify({ digest, artifactName: name, reusedFromRun: cached?.runId ?? null }));
}
