import assert from "node:assert/strict";
import test from "node:test";
import { findMacRuntimeArtifact, isTrustedMacRuntimeProducer } from "./macos-runner-runtime-cache.mjs";

const repository = "paperclipai/paperclip", digest = `sha256:${"a".repeat(64)}`;
const fork = "EmperorKonstantin/paperclip";
const good = { id: 123, repository: { full_name: repository }, path: ".github/workflows/docker.yml", event: "push", head_branch: "master", conclusion: "success", head_sha: "b".repeat(40) };
const goodFork = { ...good, repository: { full_name: fork }, head_branch: "untzr" };
const name = `macos-runner-runtime-${digest.slice(7)}`;
const artifact = { id: 778, name, workflow_run: { id: 123 }, digest: `sha256:${"c".repeat(64)}` };

test("reuses only successful image builds from each repository's release branch", () => {
  assert.equal(isTrustedMacRuntimeProducer(good, repository), true);
  assert.equal(isTrustedMacRuntimeProducer(goodFork, fork), true);
  for (const change of [{ repository: good.repository }, { event: "pull_request" }, { event: "workflow_dispatch" },
    { head_branch: "master" }, { conclusion: "failure" }, { path: ".github/workflows/macos-runner-runtime.yml" },
    { head_sha: "invalid" }]) {
    assert.equal(isTrustedMacRuntimeProducer({ ...goodFork, ...change }, fork), false);
  }
});

test("selects the exact artifact ID from a verified push in the same fork", async () => {
  const records = [{ ...artifact, id: 777, workflow_run: { id: 12 } }, artifact];
  const fetchImpl = async url => {
    assert.ok(url.startsWith(`https://api.github.com/repos/${fork}/`));
    return { ok: true, json: async () => url.includes("actions/artifacts")
      ? { artifacts: records } : url.endsWith("/12") ? { ...goodFork, id: 12, event: "pull_request" } : goodFork };
  };
  assert.deepEqual(await findMacRuntimeArtifact({ digest, repository: fork, token: "fixture", fetchImpl }),
    { runId: 123, artifactId: 778 });
});

test("unlisted forks do not look up or trust another repository's artifacts", async () => {
  assert.equal(await findMacRuntimeArtifact({ digest, repository: "fork/project", token: "fixture", fetchImpl: () => { throw Error("network forbidden"); } }), null);
});

test("expired artifacts, other input digests, and missing artifact digests cause a cache miss", async () => {
  const records = [{ ...artifact, expired: true }, { ...artifact, name: "other-inputs" }, { ...artifact, digest: null }];
  const fetchImpl = async url => {
    assert.ok(url.includes(`actions/artifacts?name=${name}`));
    return { ok: true, json: async () => ({ artifacts: records }) };
  };
  assert.equal(await findMacRuntimeArtifact({ digest, repository: fork, token: "fixture", fetchImpl }), null);
});
