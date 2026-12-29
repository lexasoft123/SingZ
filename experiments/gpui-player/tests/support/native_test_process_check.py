"""Check that external helper termination fits the crash driver's timing budget."""

import os
import signal
import subprocess
import sys
import time
import unittest

from native_test_process import kill_now, process_alive


class KillNowTest(unittest.TestCase):
    def test_sleeper_dies_within_50_ms(self):
        child = subprocess.Popen(
            [sys.executable, '-c', 'import time; print("ready", flush=True); time.sleep(60)'],
            stdout=subprocess.PIPE, text=True,
        )
        try:
            self.assertEqual(child.stdout.readline(), 'ready\n')
            self.assertIsNone(child.poll())
            self.assertTrue(process_alive(child.pid))
            deadline = time.monotonic() + .050
            kill_now(child.pid)
            expected = signal.SIGTERM if os.name == 'nt' else -signal.SIGKILL
            self.assertEqual(child.wait(timeout=max(0, deadline - time.monotonic())), expected)
            self.assertLessEqual(time.monotonic(), deadline)
            self.assertFalse(process_alive(child.pid))
        finally:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=5)
            child.stdout.close()


if __name__ == '__main__':
    unittest.main()
