import { describe, expect, it } from "vitest";
import {
  applyManagedCodexNetwork,
  hasReadOnlyCodexRequirementsMount,
  verifyManagedCodexRequirements,
} from "./managed-codex-network.js";

const requirements = [
  'allowed_approval_policies = ["never"]',
  'allowed_sandbox_modes = ["read-only", "workspace-write"]',
  'allowed_web_search_modes = ["cached", "disabled"]',
  "[experimental_network]",
  "enabled = true",
  "managed_allowed_domains_only = true",
  'allowed_domains = ["github.com", "api.github.com", "registry.npmjs.org"]',
  "allow_upstream_proxy = false",
  "allow_local_binding = false",
  "enable_socks5 = false",
  "enable_socks5_udp = false",
  "dangerously_allow_non_loopback_proxy = false",
  "dangerously_allow_all_unix_sockets = false",
].join("\n");

const input = {
  setting: "true",
  adapterType: "codex_local",
  targetKind: "local",
  runtimeKind: "legacy",
  agentConfig: {},
  runtimeConfig: { model: "fixture-model" },
};

describe("managed Codex network requirements", () => {
  it("accepts an exact domain allowlist with administrator-owned restrictions", () => {
    expect(() => verifyManagedCodexRequirements(requirements)).not.toThrow();
  });

  it.each([
    ["managed_allowed_domains_only = true", "managed_allowed_domains_only = false"],
    ["allow_upstream_proxy = false", "allow_upstream_proxy = true"],
    ["allow_local_binding = false", "allow_local_binding = true"],
    ["enable_socks5_udp = false", "enable_socks5_udp = true"],
    ['"github.com"', '"*.example.com"'],
    ['"github.com"', '"127.0.0.1"'],
    ['"read-only"', '"danger-full-access"'],
    ['"never"', '"on-request"'],
    ['"cached"', '"live"'],
  ])("rejects broadening %s", (before, after) => {
    expect(() => verifyManagedCodexRequirements(requirements.replace(before, after))).toThrow();
  });

  it("checks the exact requirements file mount and its effective access mode", () => {
    const row = "42 12 0:10 /config /etc/codex/requirements.toml ro,nosuid - ext4 /dev/fixture rw";
    expect(hasReadOnlyCodexRequirementsMount(row)).toBe(true);
    expect(hasReadOnlyCodexRequirementsMount(row.replace("ro,nosuid", "rw,nosuid"))).toBe(false);
    expect(hasReadOnlyCodexRequirementsMount(row.replace("requirements.toml", "other.toml"))).toBe(false);
  });
});

describe("managed Codex admission", () => {
  it("preserves the normal launcher when the policy is disabled", async () => {
    expect(await applyManagedCodexNetwork({ ...input, setting: undefined })).toBe(input.runtimeConfig);
  });

  it.runIf(process.platform === "linux")("launches local CLI work with the system requirements and sandbox enabled", async () => {
    expect(await applyManagedCodexNetwork(input, async () => requirements)).toEqual({
      model: "fixture-model",
      command: "/usr/local/bin/codex",
      engine: "cli",
      dangerouslyBypassApprovalsAndSandbox: false,
    });
    await expect(applyManagedCodexNetwork(input, async () => "")).rejects.toThrow("valid administrator requirements");
  });

  it.each([
    { adapterType: "claude_local" }, { targetKind: "remote" }, { runtimeKind: "native" },
    { agentConfig: { command: "other" } }, { agentConfig: { engine: "acp" } },
    { agentConfig: { dangerouslyBypassApprovalsAndSandbox: true } },
    { agentConfig: { extraArgs: ["--profile", "fixture"] } },
    { agentConfig: { env: { NODE_OPTIONS: "fixture" } } },
  ])("rejects a runtime outside the managed policy %#", async (override) => {
    await expect(applyManagedCodexNetwork({ ...input, ...override }, async () => requirements)).rejects.toThrow();
  });
});
