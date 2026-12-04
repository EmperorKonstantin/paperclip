import { lstat, readFile } from "node:fs/promises";
import { parse } from "smol-toml";

const requirementsPath = "/etc/codex/requirements.toml";
const codexCommand = "/usr/local/bin/codex";
const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const unsafeEnvironment = [
  "PATH", "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV",
  "PAPERCLIP_MANAGED_CODEX_NETWORK",
];
const disabledNetworkOptions = [
  "allow_upstream_proxy", "allow_local_binding", "enable_socks5", "enable_socks5_udp",
  "dangerously_allow_non_loopback_proxy", "dangerously_allow_all_unix_sockets",
];

function allowsOnly(value: unknown, approved: string[]): boolean {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => approved.includes(entry));
}

/** Validate the system requirements before selecting a managed local command runtime. */
export function verifyManagedCodexRequirements(source: string): void {
  const policy = parse(source);
  const configuredNetwork = policy.experimental_network;
  const network = configuredNetwork && typeof configuredNetwork === "object" && !Array.isArray(configuredNetwork)
    ? configuredNetwork as Record<string, unknown> : null;
  if (!network || network.enabled !== true ||
      network.managed_allowed_domains_only !== true ||
      !Array.isArray(network.allowed_domains) || network.allowed_domains.length === 0 ||
      !network.allowed_domains.every((domain) => typeof domain === "string" && hostname.test(domain)) ||
      Object.keys(network).some((key) =>
        !["enabled", "managed_allowed_domains_only", "allowed_domains", "denied_domains", ...disabledNetworkOptions].includes(key)) ||
      disabledNetworkOptions.some((key) => network[key] !== false) ||
      !allowsOnly(policy.allowed_approval_policies, ["never"]) ||
      !allowsOnly(policy.allowed_sandbox_modes, ["read-only", "workspace-write"]) ||
      !allowsOnly(policy.allowed_web_search_modes, ["cached", "disabled"])) {
    throw new Error("Managed Codex network requires an exact administrator allowlist and restricted system requirements.");
  }
}

export function hasReadOnlyCodexRequirementsMount(mounts: string): boolean {
  const entry = mounts.split("\n").map((line) => line.split(" ")).findLast((fields) => fields[4] === requirementsPath);
  return entry?.[5]?.split(",").includes("ro") === true;
}

async function readManagedCodexRequirements(): Promise<string> {
  const [requirements, mounts] = await Promise.all([
    lstat(requirementsPath),
    readFile("/proc/self/mountinfo", "utf8"),
  ]);
  if (!requirements.isFile() || requirements.uid !== 0 || (requirements.mode & 0o022) !== 0 ||
      !hasReadOnlyCodexRequirementsMount(mounts)) {
    throw new Error("Install the administrator's Codex requirements as a read-only file mount.");
  }
  return readFile(requirementsPath, "utf8");
}

export async function applyManagedCodexNetwork(input: {
  setting: string | undefined;
  adapterType: string;
  targetKind: string | undefined;
  runtimeKind: string;
  agentConfig: Record<string, unknown>;
  runtimeConfig: Record<string, unknown>;
}, loadRequirements = readManagedCodexRequirements): Promise<Record<string, unknown>> {
  const { setting, adapterType, targetKind, runtimeKind, agentConfig, runtimeConfig } = input;
  if (setting === undefined || setting === "false") return runtimeConfig;
  if (setting !== "true") throw new Error("Set PAPERCLIP_MANAGED_CODEX_NETWORK to true or false.");
  if (process.platform !== "linux" || adapterType !== "codex_local" ||
      (targetKind !== undefined && targetKind !== "local") || runtimeKind === "native") {
    throw new Error("Managed Codex network requires the local Linux Codex CLI runtime.");
  }

  const env = agentConfig.env;
  if ((agentConfig.command !== undefined && agentConfig.command !== "codex" && agentConfig.command !== codexCommand) ||
      (agentConfig.engine !== undefined && agentConfig.engine !== "cli") ||
      agentConfig.dangerouslyBypassApprovalsAndSandbox === true || agentConfig.dangerouslyBypassSandbox === true ||
      [agentConfig.args, agentConfig.extraArgs].some((args) => args !== undefined && (!Array.isArray(args) || args.length > 0)) ||
      (env && typeof env === "object" &&
        Object.keys(env).some((name) => unsafeEnvironment.includes(name.toUpperCase())))) {
    throw new Error("Managed Codex network requires the installed Codex CLI and controller-owned sandbox settings.");
  }

  try {
    verifyManagedCodexRequirements(await loadRequirements());
  } catch {
    throw new Error("Managed Codex network requires valid administrator requirements at /etc/codex/requirements.toml.");
  }
  return { ...runtimeConfig, command: codexCommand, engine: "cli", dangerouslyBypassApprovalsAndSandbox: false };
}
