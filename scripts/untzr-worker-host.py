"""Host only. One accepted systemd socket on stdin, with a delegated worker leaf."""
import os
from pathlib import Path
import re
import socket
import struct
import sys

ROOT = Path("/sys/fs/cgroup")
LIMITS = {"memory.max": "3758096384", "memory.swap.max": "0",
          "memory.oom.group": "1", "cpu.max": "100000 100000"}


def available(parent, workers):
    # The systemd service owns a single sleep process. Include descendants
    # of cancelled runs even when no running database row remains.
    if (workers / "pids.current").read_text().strip() != "1":
        return False
    pids = (workers / "cgroup.procs").read_text().split()
    if len(pids) != 1 or Path("/proc", pids[0], "comm").read_text().strip() != "sleep":
        return False
    used = int((parent / "memory.current").read_text())
    stats = dict(line.split() for line in (parent / "memory.stat").read_text().splitlines())
    inactive = int(stats["inactive_file"])
    return (parent / "memory.max").read_text().strip() == "6442450944" and (
        0 <= inactive <= used and used - inactive <= 2048 * 1024**2
    )


def register(peer, source, workers, uid):
    peer.settimeout(3)
    pid, caller, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if pid <= 1 or caller != uid or source == workers:
        raise PermissionError("invalid worker caller")
    request = peer.makefile("rb").readline(64)
    if request not in (b"register e2-standard-2-v1\n", b"capacity e2-standard-2-v1\n"):
        raise ValueError("unknown profile")
    # Read through a pinned proc directory. A replacement PID cannot satisfy
    # the post-migration verification on the original process.
    proc = os.open(f"/proc/{pid}", os.O_DIRECTORY | os.O_RDONLY)
    try:
        def membership():
            with open(os.open("cgroup", os.O_RDONLY, dir_fd=proc), "r") as stream:
                return stream.read().strip()

        def check_limits():
            for key, expected in LIMITS.items():
                if (workers / key).read_text().strip() != expected:
                    raise RuntimeError(f"unexpected worker {key}")

        check_limits()
        if membership() != f"0::/{source.relative_to(ROOT)}":
            raise PermissionError("caller is outside the pilot")
        if request == b"capacity e2-standard-2-v1\n":
            ready = workers.parent == source.parent and available(source.parent, workers)
            peer.sendall(b"available e2-standard-2-v1\n" if ready else b"busy\n")
            return
        (workers / "cgroup.procs").write_text(str(pid))
        if membership() != f"0::/{workers.relative_to(ROOT)}":
            raise RuntimeError("worker migration failed")
        check_limits()
        peer.sendall(b"enforced e2-standard-2-v1 3758096384\n")
    finally:
        os.close(proc)


def pilot_source(parent):
    # Docker rotates the container ID on replacement. Authorize a single
    # controller only in the operator-created, bounded pilot slice.
    candidates = [entry for entry in parent.glob("docker-*.scope")
                  if re.fullmatch(r"docker-[a-f0-9]{64}\.scope", entry.name)]
    if len(candidates) != 1 or (parent / "memory.max").read_text().strip() != "6442450944":
        raise RuntimeError("expected one controller in the bounded pilot slice")
    return candidates[0]


if __name__ == "__main__":
    source, workers, uid = sys.argv[1:]
    if source == "pilot":
        source = pilot_source(ROOT / "untzr.slice")
    with socket.socket(fileno=0) as connection:
        register(connection, Path(source).resolve(strict=True), Path(workers).resolve(strict=True), int(uid))
