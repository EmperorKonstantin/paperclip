import os
from pathlib import Path
import runpy
import socket
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import patch

client = runpy.run_path(str(Path(__file__).with_name("untzr-worker.py")))
host = runpy.run_path(str(Path(__file__).with_name("untzr-worker-host.py")))


class WorkerBoundary(unittest.TestCase):
    def test_pilot_rejects_ambiguous_or_unbounded_controllers(self):
        with TemporaryDirectory() as tmp:
            parent = Path(tmp)
            first = parent / ("docker-" + "a" * 64 + ".scope")
            first.mkdir()
            limit = parent / "memory.max"
            limit.write_text("max")
            with self.assertRaises(RuntimeError):
                host["pilot_source"](parent)
            limit.write_text("6442450944")
            self.assertEqual(host["pilot_source"](parent), first)
            (parent / ("docker-" + "b" * 64 + ".scope")).mkdir()
            with self.assertRaises(RuntimeError):
                host["pilot_source"](parent)

    def test_no_exec_without_exact_ack(self):
        for response in (b"", b"enforced\n", b"enforced e2-standard-2-v1 999\n"):
            with patch("socket.socket") as sock, patch("os.execvp") as launch:
                peer = sock.return_value.__enter__.return_value
                peer.makefile.return_value.readline.return_value = response
                with self.assertRaises(SystemExit):
                    client["main"]()
                launch.assert_not_called()

    def test_same_process_exec_after_registration(self):
        with patch("socket.socket") as sock, patch("os.execvp") as launch, \
                patch.dict(os.environ), patch("sys.argv", ["launcher", "worker", "test"]):
            peer = sock.return_value.__enter__.return_value
            peer.makefile.return_value.readline.return_value = client["ACK"]
            client["main"]()
            peer.sendall.assert_called_once_with(b"register e2-standard-2-v1\n")
            launch.assert_called_once_with("worker", ["worker", "test"])
            self.assertEqual(os.environ["RUST_TEST_THREADS"], "1")

    def test_host_refuses_other_uid_before_migration(self):
        left, right = socket.socketpair()
        with left, right, self.assertRaises(PermissionError):
            host["register"](left, Path("/source"), Path("/workers"), os.getuid() + 1)


if __name__ == "__main__":
    unittest.main()
