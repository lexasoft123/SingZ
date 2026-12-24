"""Process controls for the native GPUI test drivers."""

import os
import signal
import subprocess

if os.name == 'nt':
    import _winapi


def kill_now(pid):
    """Terminate a process directly, without starting a command-line tool."""
    # CPython implements non-console signals with TerminateProcess on Windows.
    os.kill(pid, signal.SIGTERM if os.name == 'nt' else signal.SIGKILL)


def process_alive(pid):
    """Probe an owned PID without terminating or interrupting it."""
    if os.name == 'nt':
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        except OSError as error:
            if error.winerror == 87:  # ERROR_INVALID_PARAMETER: no such PID
                return False
            raise
        try:
            return _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT
        finally:
            _winapi.CloseHandle(handle)

    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def kill_tree(pid):
    """Clean up an owned Windows process tree or POSIX process group."""
    if os.name == 'nt':
        try:
            subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=5)
        except subprocess.TimeoutExpired:
            pass  # cleanup is best effort; never mask the test's own failure
    else:
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
