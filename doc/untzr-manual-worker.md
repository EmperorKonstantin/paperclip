# Manual worker pilot

This profile is for one Linux cgroup v2 host serving a single pilot installation.
Keep automatic heartbeat scheduling disabled. Leave the profile unset on other
installations. Configure the controller with all five values. To keep monitoring responsive,
set PAPERCLIP_UNTZR_DAEMON_AGENT_ID to the controller's verified process-adapter
Daemon UUID. No other agent bypasses the slot.

```sh
PAPERCLIP_UNTZR_WORKER_PROFILE=e2-standard-2-v1
PAPERCLIP_UNTZR_WORKER_SLOTS=1
PAPERCLIP_UNTZR_WORKER_MEMORY_MIB=3584
PAPERCLIP_UNTZR_MIN_AVAILABLE_MIB=1536
PAPERCLIP_UNTZR_WORKER_TEST_THREADS=1
```

The slot spans agents on this installation. Admission checks Linux MemAvailable
and serializes the running transition in PostgreSQL. A waiting run keeps its
deadline in runner_profile_json. The issue run list and detail show
`queueReason=worker_capacity` while queued. Detail also shows `capacityRetryAt`
in UTC. Rechecks target the saved run every 30 seconds under pressure and
use the ordinary execution gates. Startup reconstructs outstanding deadlines.
A cancelled entry ceases to be eligible.

## Operator interface

Create two sibling leaves under a delegated parent with memory and CPU
controllers enabled. Keep the controller, database, relay and SSH outside the
worker leaf. Configure the worker leaf with the exact values below. Check all
ancestor limits too. The controller needs enough capacity for its measured
peak and the host services.

| File | Value |
| --- | --- |
| memory.max | 3758096384 |
| memory.swap.max | 0 |
| memory.oom.group | 1 |
| cpu.max | 100000 100000 |

For each admission, require 5120 MiB host MemAvailable to cover a full
3584 MiB worker and 1536 MiB host reserve. Require the controller leaf's
6144 MiB ceiling and at most 2048 MiB in use after excluding inactive
file cache. The 6144 MiB shared parent then has room for the worker
and another 512 MiB of controller growth. A missing or unreadable limit
keeps the run queued. The controller also asks the host for a capacity
probe before claiming the slot. The host verifies the shared parent's
usage and requires the worker service to contain just its sleep process.
A worker still exiting after cancellation keeps the slot occupied.
A running agent occupies the slot according to
its dispatch record, even after its adapter changes.

On the resized pilot the guest reported 7947 MiB usable and 6784 MiB
available while idle. Across 90 eight-second samples during overlapping
assignments before enforcement, minimum available memory was 3910 MiB.
The cgroup peaked at 6393 MiB including cache, with sampled anonymous
memory up to 3226 MiB and no OOM kills. These measurements describe the
unprofiled pilot.

Install scripts/untzr-worker-host.py on the host under operator ownership.
Use a systemd Unix stream socket with Accept=yes, mode 0660, accessible only
to the pilot service group. Pass each accepted connection as standard input
to a service running in the host PID and cgroup namespaces. Its command is

```text
/usr/bin/python3 -I -S /opt/untzr/untzr-worker-host.py CONTROLLER_LEAF WORKER_LEAF HOST_UID
```

Pass absolute cgroup paths and the host-mapped numeric UID of the worker.
For the dedicated pilot, use "pilot" for CONTROLLER_LEAF to resolve the sole
Docker scope inside the 6144 MiB untzr.slice at each registration. The rollout
uses /sys/fs/cgroup/untzr.slice/untzr-workers.service for the worker leaf
and host UID 1000. The image label advertises protocol compatibility. The
controller must successfully launch a probe through this service before
listening, and reports workerCapacity only after recovery registration.
Use a dedicated service account with only the cgroup migration rights for
the two leaves and their common ancestor. Keep this helper outside the worker
leaf. Bind only the socket directory read-only at /run/untzr with the socket
named worker.sock. Never grant container privileges or expose writable cgroups.
Keep the launcher root-owned. The pilot requires a trusted container runtime
and host helper. The socket accepts no PID, path or command from the client.

The launcher's own PID connects before exec. The helper reads SO_PEERCRED,
checks source membership and limits, moves the peer, verifies membership
and limits again, then acknowledges. A missing or negative acknowledgement
stops launch. Descendants inherit the leaf. Inspect the worker leaf after
container restart and after OOM. Do not manually release a lease or retry
a run whose process or export is unresolved.

## Recovery and qualification

Startup and scoped changes drive legacy owner and terminal lease checks.
A live lease waits until expiry. A legacy run that requires the stale-age
guard waits five minutes from its last update. Ownership uncertainty can
extend that wait indefinitely. Inspect controller and child birth evidence,
the run error, the host and pending exports before using Stop. After proof,
check for the failed run, released checkout and eligible cleanup on the
next pass. Allow 30 seconds for coalesced notifications per step plus
database and provider latency. Existing user Retry receipts use normal
authorization. No new process-loss retry is requested by manual recovery.

Before claiming enforcement, the operator must record idle and peak
memory.current, memory.peak, memory.events and MemAvailable during overlapping
QA and build demand, plus API latency, SSH and authenticated relay checks.
Check PID membership for each launcher and a grandchild, force a worker OOM
in a disposable canary and verify controller survival and one waiting start.
Repeat container loss before and after cancellation, including an authorized
retry and a case without one. Verify one terminal retry, preserved exports,
no duplicate execution and no SQL after idle. Deployment requires separate approval.

Run the kernel regression from scripts/ on a Linux host with user systemd
and delegated CPU, memory and PID controllers. This uses a disposable worker
leaf and never changes the live pilot. It checks production settings during
registration, then reduces the test leaf to 64 MiB to provoke one group OOM.

```sh
python3 test-untzr-worker.py
systemd-run --user --wait --collect --pipe -p Delegate=yes -p OOMPolicy=continue \
  -p MemoryMax=256M -p MemorySwapMax=0 -p RuntimeMaxSec=45 \
  -p "WorkingDirectory=$PWD" /usr/bin/python3 -I -S test-untzr-cgroup.py
```
