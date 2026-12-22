import { setTimeout as delay } from "node:timers/promises";

export function transientBrokerStatus(status: number) {
  return [408, 502, 503, 504].includes(status);
}

/** Only idempotent reads may enter this budget. Never replay a publication or a stage transition. */
export async function brokerRead(url: URL, init: RequestInit, label: string, timeoutMs = 25_000) {
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(url, { ...init, signal, redirect: "error" });
      if (attempt || !transientBrokerStatus(response.status)) return response;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      if (attempt) throw new Error(label + (signal.aborted ? " timed out" : " could not be reached") +
        ". Check the assignment connection and retry.");
    }
    await delay(250 + Math.floor(Math.random() * 250));
  }
}
