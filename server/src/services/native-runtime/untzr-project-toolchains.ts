import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parse } from "smol-toml";
import { z } from "zod";

const runFile = promisify(execFile);
const systemPath = "/usr/local/bin:/usr/bin:/bin";
const version = z.string().regex(/^[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/);
const toolId = z.string().regex(/^[a-z][a-z0-9-]{0,49}$/);
const defaultCatalog = { rust: "core:rust", ruby: "core:ruby", node: "core:node", python: "core:python" };
const catalogSchema = z.record(toolId, z.string().regex(/^(?:core|aqua):[a-zA-Z0-9._/-]+$/));
const declarationSchema = z.object({
  runtimes: z.record(toolId, version).optional(),
  prerequisites: z.record(toolId, version).optional(),
}).strict();

export function discoverUntzrRuntimePins(files: Record<string, string>) {
  const declaration = declarationSchema.parse(parse(files[".untzr/toolchains.toml"] ?? ""));
  const rust = files["rust-toolchain.toml"] === undefined ? null : parse(files["rust-toolchain.toml"]).toolchain;
  const rustProfile = z.object({
    channel: version, components: z.array(z.enum(["rustfmt", "clippy", "rust-src", "rust-analyzer", "llvm-tools"])).max(5).optional(),
  }).safeParse(rust);
  const pins = new Map<string, string>();
  for (const [name, raw] of Object.entries({
    rust: rustProfile.success ? rustProfile.data.channel : undefined,
    ruby: files[".ruby-version"],
    node: files[".node-version"] ?? files[".nvmrc"],
    python: files[".python-version"],
  })) {
    const pin = version.safeParse(raw?.trim().replace(/^v/, ""));
    if (pin.success) pins.set(name, pin.data);
  }
  for (const [name, pin] of Object.entries({ ...declaration.runtimes, ...declaration.prerequisites })) pins.set(name, pin);
  if (rust && !pins.has("rust")) throw new Error("Project setup requires an exact Rust version in rust-toolchain.toml.");
  const bundler = version.safeParse(/^BUNDLED WITH\s*\n\s+(\S+)\s*$/m.exec(files["Gemfile.lock"] ?? "")?.[1]);
  return { pins, rustComponents: rustProfile.success ? rustProfile.data.components ?? [] : [],
    bundler: bundler.success ? bundler.data : null };
}

export async function prepareUntzrProjectToolchains(input: {
  cwd: string; commit: string; companyId: string; projectId: string; correction?: boolean; signal?: AbortSignal;
}): Promise<{ environment: Record<string, string>; instructions: string; readOnlyRoot: string }> {
  if (!/^[a-f0-9]{40}$/.test(input.commit) || !isAbsolute(input.cwd)) {
    throw new Error("Project setup requires the pinned commit and assigned local checkout.");
  }
  const git = (args: string[]) => runFile("/usr/bin/git", args, {
    cwd: input.cwd, timeout: 8000, maxBuffer: 2 * 1024 * 1024, signal: input.signal,
    env: { PATH: systemPath, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
  await git(["cat-file", "-e", input.commit + "^{commit}"]);
  const files: Record<string, string> = {};
  const candidates = [".untzr/toolchains.toml", "rust-toolchain.toml", ".ruby-version", ".node-version",
    ".nvmrc", ".python-version", "Gemfile.lock"];
  const tracked = (await git(["ls-tree", "--name-only", "-r", input.commit, "--", ...candidates])).stdout.split("\n");
  for (const file of candidates) {
    if (tracked.includes(file)) files[file] = (await git(["show", input.commit + ":" + file])).stdout;
  }
  const setup = discoverUntzrRuntimePins(files);
  const extensions = catalogSchema.parse(JSON.parse(process.env.PAPERCLIP_UNTZR_TOOLCHAIN_CATALOG ?? "{}"));
  const catalog: Readonly<Record<string, string>> = { ...defaultCatalog, ...extensions };
  const tools = [...setup.pins].map(([name, pin]) => {
    const recipe = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
    if (!recipe) throw new Error("No approved setup recipe for " + name + "@" + pin + ". Add it to the project toolchain catalog.");
    return recipe + "@" + pin;
  });
  const locked = (await git(["ls-tree", "-rz", input.commit])).stdout.split("\0").flatMap(entry => {
    const match = /^100(?:644|755) blob ([a-f0-9]{40})\t((?:[A-Za-z0-9._-]+\/){0,3}(?:Cargo\.lock|Gemfile\.lock|uv\.lock|package-lock\.json))$/.exec(entry);
    return match ? [{ blob: match[1]!, file: match[2]! }] : [];
  });
  const identity = createHash("sha256").update(JSON.stringify({
    company: input.companyId, project: input.projectId, platform: process.platform, arch: process.arch,
    tools, locked, components: setup.rustComponents, bundler: setup.bundler, version: 1,
  })).digest("hex");
  const root = join(process.env.PAPERCLIP_UNTZR_TOOLCHAIN_ROOT ?? join(homedir(), ".untzr-toolchains"), identity);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const writable = join(input.cwd, ".untzr-cache", identity);
  const installerCargo = join(root, "cargo");
  const directories = {
    CARGO_HOME: join(writable, "cargo"), RUSTUP_HOME: join(root, "rustup"), UV_CACHE_DIR: join(writable, "uv"),
    npm_config_cache: join(writable, "npm"), BUNDLE_PATH: join(writable, "bundle"), GEM_HOME: join(root, "gems"),
    PLAYWRIGHT_BROWSERS_PATH: join(writable, "playwright"),
  };
  const commands = { "Cargo.lock": "cargo fetch --locked", "Gemfile.lock": "BUNDLE_FROZEN=true bundle install",
    "uv.lock": "uv sync --locked", "package-lock.json": "npm ci" };
  const installCommands = locked.map(({ file }) => {
    const parts = file.split("/");
    const lock = parts.pop() as keyof typeof commands;
    return "In " + (parts.join("/") || ".") + " run " + commands[lock] + ".";
  });
  const instructions = [
    "Project setup was resolved from the authorized checkout at " + input.commit + ".",
    ...tools.map(tool => "Prepared runtime " + tool + "."),
    ...installCommands.slice(0, 12),
    "Perform dependency and build commands in the assigned sandbox using committed lockfiles. Keep .untzr-cache out of the source patch. Inspect the repository for additional stack-specific setup and report an unavailable prerequisite with its failing command.",
    "Use the private local-check tool for loopback tests when available. If it is unavailable and the repository already runs the exact browser command in PR CI, continue the implementation and report that check as pending CI. Do not claim a result you did not verify.",
    input.correction
      ? "You are the engineer assigned to perform this correction in the current run. Work in the retained checkout and resolve the findings in the assignment. Previous comments, patch files and receipts are historical. Check the current changes against the starting commit and regenerate the binary full-index patch from the corrected tree. Run available checks before submitting. Submit that patch with submit_untzr_source, then call record_untzr_stage_result with this run's checks and verdict. Finish with finish_untzr_implementation using the receipt from this run. The Paperclip projects tools perform this handoff. A board API call or delegation is unnecessary."
      : "A ready implementation must submit a binary full-index Git diff through the Paperclip projects submit_untzr_source tool, then call finish_untzr_implementation with its revision ID and SHA-256. If the assignment requests untzr-evidence, use record_untzr_stage_result to record it. Use this run-scoped gateway to finish the assigned work.",
  ].join(" ");
  if (!tools.length) return { environment: directories, instructions, readOnlyRoot: root };
  const env = {
    ...directories, CARGO_HOME: installerCargo, HOME: root, PATH: systemPath, LANG: "C.UTF-8",
    MISE_NO_CONFIG: "1", MISE_DATA_DIR: join(root, "mise"), MISE_CACHE_DIR: join(root, "downloads"),
    MISE_STATE_DIR: join(root, "state"), MISE_CONFIG_DIR: join(root, "config"),
    MISE_DISABLE_DEFAULT_REGISTRY: "1", MISE_ENABLE_BACKENDS: "core,aqua",
    MISE_AUTO_INSTALL: "false", MISE_YES: "true", MISE_RUBY_COMPILE: "false",
  };
  const mise = (args: string[]) => runFile("/usr/local/bin/mise", args, {
    cwd: root, env, timeout: 240000, maxBuffer: 1024 * 1024, signal: input.signal,
  });
  for (const tool of tools) {
    try {
      await mise(["install", tool]);
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      throw new Error("Could not install " + tool + ". Check the project version pin and runner access to the approved distribution.", { cause: error });
    }
  }
  const rustVersion = setup.pins.get("rust");
  if (rustVersion && setup.rustComponents.length) {
    try {
      await mise(["exec", "core:rust@" + rustVersion, "--", "rustup", "component", "add",
        "--toolchain", rustVersion, ...setup.rustComponents]);
    } catch (error) {
      if (input.signal?.aborted) throw input.signal.reason;
      throw new Error("Could not install the requested Rust components for " + rustVersion + ": " + setup.rustComponents.join(", "), { cause: error });
    }
  }
  const rubyVersion = setup.pins.get("ruby");
  if (rubyVersion && setup.bundler) {
    const bundled = ["exec", "core:ruby@" + rubyVersion, "--", "gem"];
    try {
      const installed = await mise([...bundled, "list", "--installed", "--exact", "bundler", "--version", setup.bundler]);
      if (installed.stdout.trim() !== "true") throw new Error("Bundler is missing.");
    } catch {
      try {
        await mise([...bundled, "install", "bundler", "--version", setup.bundler, "--no-document", "--clear-sources", "--source", "https://rubygems.org"]);
      } catch (error) {
        if (input.signal?.aborted) throw input.signal.reason;
        throw new Error("Could not install Bundler " + setup.bundler + ". Check Gemfile.lock and the approved gem registry.", { cause: error });
      }
    }
  }
  const projected = z.object({ PATH: z.string().min(1) }).parse(JSON.parse((await mise(["env", "--json", ...tools])).stdout));
  const toolchainPath = [join(directories.GEM_HOME, "bin"), projected.PATH].join(":");
  return { environment: { ...directories, ...(rustVersion ? { RUSTUP_TOOLCHAIN: rustVersion } : {}),
    PATH: toolchainPath, PAPERCLIP_UNTZR_TOOLCHAIN_PATH: toolchainPath }, instructions, readOnlyRoot: root };
}
