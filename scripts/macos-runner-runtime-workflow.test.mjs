import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";
import YAML from "yaml";

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the macOS producer builds the pinned executable on its native target and tests the real server", () => {
  const workflow = YAML.parse(read(".github/workflows/macos-runner-runtime.yml"));
  assert.equal(workflow.jobs.build["runs-on"], "macos-15");
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  const steps = workflow.jobs.build.steps;
  assert.equal(steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version"], "24.21.0");
  assert.equal(workflow.jobs.verify_linux_controller.steps.find(step => step.uses?.startsWith("actions/setup-node@")).with["node-version"], 24);
  assert.ok(steps.some(step => step.run?.includes("build:binary")));
  assert.ok(steps.some(step => step.run?.includes("qualify-opencode-runtime.test.mjs") && step.env?.PAPERCLIP_OPENCODE_QUALIFY === "1"));
  assert.ok(steps.some(step => step.run?.includes("macos-runner-runtime.mjs package") && step.run.includes('"$GITHUB_SHA"')));
  assert.ok(steps.some(step => step.run?.includes("macos-runner-runtime.mjs install") && step.run.includes("await verifyRemoteProviderPack")));
  assert.equal(JSON.parse(read("packages/paperclip-runner/package.json")).dependencies["opencode-ai"], "1.18.34");
});

test("downloaded runtime inputs keep the image checkout clean", () => {
  const paths = ["docker/remote-runtimes/darwin-arm64.json", "docker/remote-runtimes/darwin-arm64.tar.gz"];
  const ignored = execFileSync("git", ["check-ignore", "--no-index", ...paths], { cwd: new URL("..", import.meta.url), encoding: "utf8" });
  assert.deepEqual(ignored.trim().split("\n"), paths);
});

test("a missing or invalid cached download falls back to a fresh native build", () => {
  const { jobs } = YAML.parse(read(".github/workflows/macos-runner-runtime.yml"));
  const download = jobs.build.steps.find(step => step.id === "download-cache");
  const reuse = jobs.build.steps.find(step => step.id === "reuse-cache");
  assert.equal(download.with["artifact-ids"], "${{ steps.cached.outputs.artifact_id }}");
  assert.equal(download.with["digest-mismatch"], "error");
  assert.equal(download["continue-on-error"], true);
  assert.equal(reuse.if, "steps.download-cache.outcome == 'success'");
  assert.equal(reuse["continue-on-error"], true);
  assert.match(reuse.run, /macos-runner-runtime\.mjs install/);
  assert.equal(jobs.build.steps.find(step => step.run?.startsWith("pnpm install")).if,
    "steps.reuse-cache.outcome != 'success'");
  assert.ok(jobs.verify_linux_controller.steps.some(step => step.run?.includes("macos-runner-runtime.mjs install")));
});

for (const [path, job] of [[".github/workflows/docker.yml", "build-and-push"], [".github/workflows/docker-merge-group.yml", "build"]]) {
  test(`${path} includes the native runtime in the source image and merge-queue image`, () => {
    const workflow = YAML.parse(read(path));
    assert.equal(workflow.jobs.macos_runner_runtime.uses, "./.github/workflows/macos-runner-runtime.yml");
    const build = workflow.jobs[job];
    assert.ok([build.needs].flat().includes("macos_runner_runtime"));
    const download = build.steps.find(step => step.name === "Download the native macOS SSH runtime");
    const nativeArtifact = "needs.macos_runner_runtime.outputs.artifact_name";
    const artifact = job === "build-and-push"
      ? "needs.cached_macos_runner_runtime.outputs.artifact_name || " + nativeArtifact
      : nativeArtifact;
    assert.equal(download.with.name, "${{ " + artifact + " }}");
    assert.equal(download.with.path, "docker/remote-runtimes/");
  });
}

test("the Untzr release only replaces native execution with a verified identical runtime", () => {
  const { jobs } = YAML.parse(read(".github/workflows/docker.yml"));
  const cache = jobs.cached_macos_runner_runtime;
  assert.equal(cache.if, "github.repository == 'EmperorKonstantin/paperclip' && github.ref == 'refs/heads/untzr'");
  assert.equal(cache["runs-on"], "ubuntu-latest");
  assert.deepEqual(cache.permissions, { contents: "read", actions: "read" });
  assert.match(cache.steps.find(step => step.id === "cached").run, /macos-runner-runtime-cache\.mjs/);
  const download = cache.steps.find(step => step.id === "download");
  assert.equal(download.with["digest-mismatch"], "error");
  assert.equal(download.with["run-id"], "${{ steps.cached.outputs.run_id }}");
  const verify = cache.steps.find(step => step.id === "verify");
  assert.equal(verify.if, "steps.download.outcome == 'success'");
  assert.match(verify.run, /macos-runner-runtime\.mjs install[\s\S]*"\$RUNTIME_INPUTS_DIGEST"/);
  assert.equal(cache.steps.find(step => step.id === "upload").if, "steps.verify.outcome == 'success'");
  assert.match(cache.outputs.artifact_name, /steps.upload.outcome == 'success'/);
  assert.match(jobs.macos_runner_runtime.if, /needs.cached_macos_runner_runtime.outputs.artifact_name == ''/);
  assert.match(jobs["build-and-push"].if, /needs.macos_runner_runtime.result == 'success'/);
});

test("Core installs the additional Mac runtime without replacing the Linux pack contract", () => {
  const docker = read("Dockerfile");
  assert.match(docker, /COPY --exclude=docker\/remote-runtimes \. \./);
  assert.match(docker, /macos-runner-runtime\.mjs install .* "\$\{PAPERCLIP_BUILD_COMMIT\}"/);
  assert.match(docker, /ENV PAPERCLIP_RUNNER_REMOTE_PROVIDER_PACK_PATH=\/opt\/paperclip-runner\/provider-pack/);
});
