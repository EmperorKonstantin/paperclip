"""Run under /usr/bin/python3 -I -S. The host identifies this process via SO_PEERCRED."""
import os
import socket
import sys

SOCKET = "/run/untzr/worker.sock"
ACK = b"enforced e2-standard-2-v1 3758096384\n"


def register():
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        client.connect(SOCKET)
        client.sendall(b"register e2-standard-2-v1\n")
        if client.makefile("rb").readline(len(ACK) + 1) != ACK:
            raise RuntimeError("host did not verify the worker cgroup")


def main():
    try:
        register()
    except (OSError, RuntimeError) as error:
        sys.exit(f"Worker isolation unavailable: {error}")
    for key in ("RUST_TEST_THREADS", "CARGO_BUILD_JOBS", "GOMAXPROCS",
                "VITEST_MAX_WORKERS", "OMP_NUM_THREADS", "MAKEFLAGS"):
        os.environ[key] = "-j1" if key == "MAKEFLAGS" else "1"
    os.execvp(sys.argv[1], sys.argv[1:])


if __name__ == "__main__":
    main()
