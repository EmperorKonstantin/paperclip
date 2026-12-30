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

    def test_probe_never_runs_the_target(self):
        with patch("socket.socket") as sock, patch("os.execvp") as launch, patch("sys.argv", ["launcher", "--capacity"]):
            peer = sock.return_value.__enter__.return_value
            peer.makefile.return_value.readline.return_value = b"available e2-standard-2-v1\n"
            client["main"]()
            peer.sendall.assert_called_once_with(b"capacity e2-standard-2-v1\n")
            peer.makefile.return_value.readline.return_value = b"busy\n"
            with self.assertRaises(SystemExit):
                client["main"]()
            launch.assert_not_called()

    def test_controller_can_recover_while_busy_but_rejects_unknown_isolation(self):
        with patch("socket.socket") as sock, patch("os.execvp") as launch, patch("sys.argv", ["launcher", "--verify"]):
            peer = sock.return_value.__enter__.return_value
            peer.makefile.return_value.readline.return_value = b"busy\n"
            with patch("builtins.print") as output:
                client["main"]()
                output.assert_called_once_with("busy")
            peer.makefile.return_value.readline.return_value = b"unexpected\n"
            with self.assertRaises(SystemExit):
                client["main"]()
            launch.assert_not_called()

    def test_controller_executes_probe_in_worker_leaf_when_free(self):
        with patch("socket.socket") as sock, patch("os.execvp") as launch, patch.dict(os.environ), \
                patch("sys.argv", ["launcher", "--verify"]):
            peer = sock.return_value.__enter__.return_value
            peer.makefile.return_value.readline.side_effect = [b"available e2-standard-2-v1\n", client["ACK"]]
            with patch("builtins.print") as output:
                client["main"]()
                output.assert_called_once_with("verified", flush=True)
            launch.assert_called_once_with("/usr/bin/true", ["/usr/bin/true"])

    def test_cancelled_descendants_and_shared_memory_block_new_work(self):
        with TemporaryDirectory() as tmp, patch("pathlib.Path.read_text", autospec=True) as read:
            parent = Path(tmp)
            group = parent / "worker"
            values = {"memory.max": "6442450944", "memory.current": "2147483648",
                      "memory.stat": "inactive_file 0", "pids.current": "1", "cgroup.procs": "42", "comm": "sleep"}
            read.side_effect = lambda path: values[path.name]
            self.assertTrue(host["available"](parent, group))
            for key, invalid in (("pids.current", "2"), ("memory.current", "2147483649"),
                                 ("memory.max", "max"), ("comm", "worker")):
                with patch.dict(values, {key: invalid}):
                    self.assertFalse(host["available"](parent, group))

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
