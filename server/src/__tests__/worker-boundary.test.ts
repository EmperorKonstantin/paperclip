import { afterEach, expect, it, vi } from "vitest";
import { boundaryVerified, workerBoundaryHealth } from "../services/heartbeat/worker-capacity.js";

afterEach(() => { vi.useRealTimers(); });

it("requires an explicit launcher proof after successful exit", () => {
  expect(boundaryVerified("busy\n")).toBe(false);
  expect(boundaryVerified("verified\n")).toBe(true);
  for (const output of ["", "verified", "unknown\n", "busy\nverified\n"]) {
    expect(() => boundaryVerified(output)).toThrow("Missing worker isolation proof");
  }
});

it("arms recovery while busy and promotes readiness only after a real proof", async () => {
  vi.useFakeTimers();
  const probe = vi.fn(async () => true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("unavailable"));
  const onError = vi.fn();
  const boundary = workerBoundaryHealth(false, onError, probe);
  expect(boundary.health).toMatchObject({ isolation: "pending", recovery: "armed", scheduler: "manual" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(boundary.health.isolation).toBe("pending");
  await vi.advanceTimersByTimeAsync(90_000);
  expect(boundary.health.isolation).toBe("enforced");
  expect(probe).toHaveBeenCalledTimes(3);
  boundary.stop();
});

it("does not probe after shutdown or when already verified", async () => {
  vi.useFakeTimers();
  const probe = vi.fn(async () => true);
  workerBoundaryHealth(false, vi.fn(), probe).stop();
  const verified = workerBoundaryHealth(true, vi.fn(), probe);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(probe).not.toHaveBeenCalled();
  expect(verified.health.isolation).toBe("enforced");
  verified.stop();
});
