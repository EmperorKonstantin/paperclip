import { setTimeout as delay } from "node:timers/promises";
import { transientBrokerStatus } from "./untzr-broker-read.js";

type CheckoutScope = {
  companyId: string;
  projectId: string;
  workspaceId: string;
  repositoryId: string;
};

export type GitHubInstallationScope = CheckoutScope & { repository: string } & (
  | { operation: "checkout"; agentId?: string; issueId?: string }
  | { operation: "write"; agentId: string; issueId: string; runId: string }
);

type BrokerOptions = {
  endpoint: string;
  serviceToken: string;
  timeoutMs?: number;
};

export function untzrAssignmentBroker(env = process.env): BrokerOptions {
  return {
    endpoint: env.PAPERCLIP_UNTZR_ASSIGNMENT_CREDENTIAL_URL ?? env.PAPERCLIP_GITHUB_APP_CREDENTIAL_URL ?? "",
    serviceToken: env.PAPERCLIP_UNTZR_ASSIGNMENT_SERVICE_TOKEN ?? env.PAPERCLIP_GITHUB_APP_SERVICE_TOKEN ?? "",
  };
}

export async function requestUntzrAssignmentScope(
  options: BrokerOptions,
  request: { subject: string; companyId: string; projectId: string; apiKeyGeneration?: string },
): Promise<unknown> {
  // Same origin and service identity as the repository credential broker.
  const endpoint = new URL("./assignment-scope", brokerEndpoint(options));
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    headers: {
      accept: "application/json",
      authorization: `Bearer ${options.serviceToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(request),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new GitHubCheckoutBrokerError("denied", response.status);
  }
  return readCredentialResponse(response);
}

const MAX_RESPONSE_BYTES = 8192;
const MAX_TOKEN_LIFETIME_MS = 61 * 60 * 1000;

export type GitHubBrokerFailure = {
  code: "invalid_configuration" | "denied" | "unavailable" | "invalid_response" | "timeout";
  httpStatus?: number;
};

export class GitHubCheckoutBrokerError extends Error {
  constructor(readonly code: GitHubBrokerFailure["code"], readonly httpStatus?: number) {
    const status = httpStatus === undefined ? "" : ` (HTTP ${httpStatus})`;
    super("GitHub checkout credential broker: " + code.replaceAll("_", " ") + status);
  }
}

async function readCredentialResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new GitHubCheckoutBrokerError("invalid_response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new GitHubCheckoutBrokerError("invalid_response");
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new GitHubCheckoutBrokerError("invalid_response");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function brokerEndpoint(options: BrokerOptions): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(options.endpoint);
  } catch {
    throw new GitHubCheckoutBrokerError("invalid_configuration");
  }
  const loopback = endpoint.hostname === "127.0.0.1" || endpoint.hostname === "[::1]";
  if ((endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:"))
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !/^[A-Za-z0-9._~-]{32,1024}$/.test(options.serviceToken)) {
    throw new GitHubCheckoutBrokerError("invalid_configuration");
  }
  return endpoint;
}

/** Obtain a repository-scoped token after the caller authorizes a workspace or active run. */
export async function requestGitHubInstallationCredential(options: BrokerOptions, request: GitHubInstallationScope): Promise<string> {
  if (request.operation !== "checkout" || !request.issueId || options.timeoutMs !== undefined) {
    return credentialAttempt(options, request);
  }
  const scoped = { ...options, timeoutMs: 25_000 };
  try {
    return await credentialAttempt(scoped, request);
  } catch (error) {
    if (!(error instanceof GitHubCheckoutBrokerError) ||
        !(error.code === "timeout" || (error.code === "unavailable" &&
          (error.httpStatus === undefined || transientBrokerStatus(error.httpStatus))))) throw error;
    await delay(250 + Math.floor(Math.random() * 250));
    return credentialAttempt(scoped, request);
  }
}

async function credentialAttempt(options: BrokerOptions, request: GitHubInstallationScope): Promise<string> {
  const endpoint = brokerEndpoint(options);
  // The active-run broker rechecks assignment authorization around issuance.
  // Leave time for those checks while keeping the Git helper's 10-second deadline.
  const timeoutMs = options.timeoutMs ?? (request.operation === "write" ? 8000 : 5000);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${options.serviceToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(request),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const denied = [401, 403, 404].includes(response.status);
      throw new GitHubCheckoutBrokerError(denied ? "denied" : "unavailable", response.status);
    }
    const payload = await readCredentialResponse(response);
    if (!payload || typeof payload !== "object") throw new GitHubCheckoutBrokerError("invalid_response");
    const { token, expiresAt, scope: returnedScope } = payload as {
      token?: unknown;
      expiresAt?: unknown;
      scope?: Partial<typeof request>;
    };
    const expires = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    const lifetime = expires - Date.now();
    if (typeof token !== "string" || !/^ghs_[\x21-\x7e]{1,4092}$/.test(token)
      || !Number.isFinite(lifetime) || lifetime <= 0 || lifetime > MAX_TOKEN_LIFETIME_MS
      || Object.entries(request).some(([key, value]) => returnedScope?.[key as keyof typeof request] !== value)) {
      throw new GitHubCheckoutBrokerError("invalid_response");
    }
    return token;
  } catch (error) {
    if (error instanceof GitHubCheckoutBrokerError) throw error;
    // Transport failures can include response content or request headers.
    throw new GitHubCheckoutBrokerError(signal.aborted ? "timeout" : "unavailable");
  }
}
