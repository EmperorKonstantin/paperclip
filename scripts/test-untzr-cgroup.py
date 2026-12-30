"""Exercise the real Linux registration protocol in an isolated delegated unit.

Run from scripts/ with the systemd-run command in doc/untzr-manual-worker.md.
"""
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
import tempfile


CHILD = """
import os, subprocess, sys
from pathlib import Path
assert os.environ["VITEST_MAX_WORKERS"] == "1"
print(Path("/proc/self/cgroup").read_text().strip(), flush=True)
print(subprocess.check_output(["cat", "/proc/self/cgroup"], text=True).strip(), flush=True)
if sys.stdin.readline().strip() == "oom":
    payload = bytearray(96 * 1024**2)
"""
LAUNCH = """
import runpy, sys
main = runpy.run_path("untzr-worker.py")["main"]
main.__globals__["SOCKET"] = sys.argv.pop(1)
main()
"""


def events(group):
    return dict(line.split() for line in (group / "memory.events").read_text().splitlines())


def main():
    root = Path("/sys/fs/cgroup" + Path("/proc/self/cgroup").read_text().strip().split("::")[1])
    if (not __debug__ or os.geteuid() == 0 or not root.name.startswith("run-")
            or (root / "memory.max").read_text().strip() != str(256 * 1024**2)
            or (root / "memory.swap.max").read_text().strip() != "0"
            or (root / "cgroup.procs").read_text().split() != [str(os.getpid())]):
        raise RuntimeError("Use a dedicated unprivileged 256 MiB transient service")
    controller = root / "controller"
    worker = root / "worker"
    controller.mkdir()
    worker.mkdir()
    (controller / "cgroup.procs").write_text(str(os.getpid()))
    (root / "cgroup.subtree_control").write_text("+memory +cpu +pids")
    host = runpy.run_path("untzr-worker-host.py")
    for name, value in host["LIMITS"].items():
        (worker / name).write_text(value)
    (worker / "pids.max").write_text("16")
    with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_UNIX) as server:
        address = tmp + "/worker.sock"
        server.settimeout(7)
        server.bind(address)
        server.listen(1)
        for trial in ("oom", "next"):
            cmd = [sys.executable, "-I", "-S", "-c", LAUNCH, address, sys.executable, "-I", "-S", "-c", CHILD]
            with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
                with server.accept()[0] as peer:
                    host["register"](peer, controller, worker, os.getuid())
                for _ in range(2):
                    assert proc.stdout.readline().strip() == "0::/" + str(worker.relative_to("/sys/fs/cgroup"))
                assert str(os.getpid()) in (controller / "cgroup.procs").read_text().splitlines()
                if trial == "oom":
                    # Check production limits at registration, then shrink only this test leaf.
                    (worker / "memory.max").write_text(str(64 * 1024**2))
                proc.communicate(trial + "\n", timeout=15)
                assert proc.returncode == (-9 if trial == "oom" else 0), proc.returncode
                (worker / "memory.max").write_text(host["LIMITS"]["memory.max"])
    assert int(events(worker)["oom_kill"]) >= 1
    assert events(controller)["oom_kill"] == "0"
    print("Verified worker and grandchild membership, worker OOM, controller survival and next launch")


if __name__ == "__main__":
    main()
