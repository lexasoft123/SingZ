"""No hardware: exercise the real buffer/ioctl wrapper with an injected kernel."""
import contextlib
import ctypes as C
import errno
import gc
import importlib.util
import io
import json
import os
from pathlib import Path
import select
import signal
import sys
import threading
import time
import tracemalloc
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('box_cec', os.environ.get('SINGZ_CEC_TEST_HELPER', ROOT / 'resources/linux/cec-input.py'))
cec = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = cec
spec.loader.exec_module(cec)
NEGATIVE = '--negative-control' in sys.argv
if NEGATIVE:
    sys.argv.remove('--negative-control')
    source = Path(spec.origin).read_text().replace(
        'if value.msg[0] >> 4 != 0:',
        'if False:')
    exec(compile(source, spec.origin, 'exec'), cec.__dict__)

if '--negative-telemetry' in sys.argv:
    sys.argv.remove('--negative-telemetry')
    cec.Follower.report_telemetry = lambda *args, **kwargs: None

if '--negative-power-status' in sys.argv:
    sys.argv.remove('--negative-power-status')
    cec.Follower.power_status_reply = lambda *args, **kwargs: None


def copy(value):
    return type(value).from_buffer_copy(bytes(value))


def caps(driver='tx', name='HDMI output', capabilities=cec.REQUIRED_CAPS):
    value = cec.Caps()
    value.driver, value.name = driver.encode(), name.encode()
    value.available_log_addrs, value.capabilities = 1, capabilities
    return value


def frame(data, **fields):
    value = cec.Message()
    value.len, value.rx_status = len(data), 1
    value.msg[:len(data)] = data
    for key, item in fields.items():
        setattr(value, key, item)
    return value


class FakeKernel(cec.Kernel):
    def __init__(self, devices=None):
        super().__init__(self.ioctl_fake)
        self.devices = devices or {'/dev/cec0': (caps(), 0x1000)}
        self.opened, self.closed, self.operations, self.configurations = [], [], [], []
        self.transmissions = []
        self.tx_error = None
        self.logs = cec.LogAddrs()
        self.events, self.messages = [], []
        self.claim = True
        self.clock = 0
        self.open_errors, self.caps_errors = {}, {}

    def open(self, path):
        if path in self.open_errors:
            raise OSError(self.open_errors[path], 'open refused')
        self.opened.append(path)
        return list(self.devices).index(path) + 100

    def close(self, fd):
        self.closed.append(fd)

    def sleep(self, seconds):
        self.clock += seconds

    def ioctl_fake(self, fd, operation, buffer, mutate):
        self.operations.append(operation)
        device_caps, physical = list(self.devices.values())[fd - 100]
        if operation == cec.G_CAPS and fd in self.caps_errors:
            raise OSError(self.caps_errors[fd], 'capabilities refused')
        if operation == cec.G_CAPS:
            result = device_caps
        elif operation == cec.G_PHYS:
            result = C.c_uint16(physical)
        elif operation == cec.G_LOG:
            result = self.logs
        elif operation == cec.S_MODE:
            assert C.c_uint32.from_buffer_copy(buffer).value == 0x22
            return 0
        elif operation == cec.S_LOG:
            result = cec.LogAddrs.from_buffer_copy(buffer)
            self.configurations.append(copy(result))
            if result.num_log_addrs and self.claim:
                result.log_addr[0], result.log_addr_mask = 4, 1 << 4
            self.logs = copy(result)
        elif operation == cec.DQEVENT:
            if not self.events:
                raise BlockingIOError(errno.EAGAIN, 'no events')
            result = self.events.pop(0)
        elif operation == cec.TRANSMIT:
            if self.tx_error:
                raise OSError(self.tx_error, 'transmit unavailable')
            result = cec.Message.from_buffer_copy(buffer)
            self.transmissions.append(copy(result))
            result.sequence = len(self.transmissions)
        elif operation == cec.RECEIVE:
            if not self.messages:
                raise BlockingIOError(errno.EAGAIN, 'no messages')
            result = self.messages.pop(0)
        else:
            raise AssertionError('Unexpected ioctl, including transmit or physical-address mutation')
        buffer[:] = bytes(result)
        return 0

    def follower(self, output=None):
        adapter = cec.choose_adapter(self, paths=list(self.devices))
        return cec.Follower(self, adapter, output.append if output is not None else lambda _: None,
                            clock=lambda: self.clock, sleep=self.sleep)


def box_topology(physical0=0x1000, physical1=0xffff):
    devices = {}
    for path, driver, name, capabilities, physical in [
            ('/dev/cec0', 'dwhdmiqp-rockchip', 'fde80000.hdmi', 0x30e, physical0),
            ('/dev/cec1', 'dwhdmiqp-rockchip', 'fdea0000.hdmi', 0x30e, physical1),
            ('/dev/cec2', 'snps_hdmirx', 'snps-hdmirx', 0x22e, 0x1000)]:
        value = caps(driver, name, capabilities)
        value.available_log_addrs = 4
        devices[path] = (value, physical)
    return devices


class TopologyKernel(FakeKernel):
    def __init__(self, physical0=0x1000, physical1=0xffff):
        super().__init__(box_topology(physical0, physical1))
        self.live = set()
        self.peak_open = 0
        self.registrations = {}
        self.configured_fds = []

    def open(self, path):
        fd = super().open(path)
        assert fd not in self.live, 'opened a second descriptor on a bound adapter'
        self.live.add(fd)
        self.peak_open = max(self.peak_open, len(self.live))
        return fd

    def close(self, fd):
        assert fd in self.live, 'double close'
        self.live.remove(fd)
        super().close(fd)

    def ioctl_fake(self, fd, operation, buffer, mutate):
        assert fd in self.live, 'ioctl on a closed descriptor'
        self.logs = self.registrations.setdefault(fd, cec.LogAddrs())
        if operation == cec.S_LOG:
            self.configured_fds.append(fd)
        try:
            return super().ioctl_fake(fd, operation, buffer, mutate)
        finally:
            self.registrations[fd] = self.logs

    def physical(self, path, value):
        self.devices[path] = (self.devices[path][0], value)


class CecTests(unittest.TestCase):
    def test_uapi_layout_and_ioctl_constants(self):
        self.assertEqual([C.sizeof(t) for t in (cec.Caps, cec.LogAddrs, cec.Message, cec.Event)], [76, 92, 56, 80])
        self.assertEqual((cec.G_CAPS, cec.G_PHYS, cec.G_LOG, cec.S_LOG, cec.RECEIVE, cec.DQEVENT, cec.S_MODE),
                         (0xc04c6100, 0x80026101, 0x805c6103, 0xc05c6104, 0xc0386106, 0xc0506107, 0x40046109))
        self.assertEqual(cec.LogAddrs.osd_name.offset, 16)
        self.assertEqual(cec.Message.msg.offset, 32)

    def test_auto_rejects_receiver_and_selects_only_connected_tx(self):
        kernel = FakeKernel({'/dev/cec0': (caps('snps_hdmirx'), 0x1000), '/dev/cec1': (caps(), 0x2000)})
        selected = cec.choose_adapter(kernel, paths=list(kernel.devices))
        self.assertEqual(selected.path, '/dev/cec1')
        self.assertEqual(kernel.closed, [100])
        self.assertEqual(kernel.configurations, [])
        kernel.close(selected.fd)

    def test_explicit_receiver_is_rejected_without_mutation(self):
        for driver, name in [('snps_hdmirx', 'HDMI'), ('test', 'HDMI receiver')]:
            kernel = FakeKernel({'/dev/cec0': (caps(driver, name), 0x1000)})
            with self.assertRaisesRegex(cec.Unavailable, 'receiver'):
                cec.choose_adapter(kernel, '/dev/cec0')
            self.assertEqual(kernel.closed, [100])
            self.assertEqual(kernel.configurations, [])

    def test_multiple_connected_outputs_fail_closed(self):
        kernel = FakeKernel({'/dev/cec0': (caps(), 0x1000), '/dev/cec1': (caps(), 0x2000)})
        with self.assertRaisesRegex(cec.Unavailable, 'Multiple'):
            cec.choose_adapter(kernel, paths=list(kernel.devices))
        self.assertEqual(kernel.closed, [100, 101])
        self.assertEqual(kernel.configurations, [])

    def test_incapable_is_not_a_tx_candidate(self):
        for physical, capability in [(0x1000, 0)]:
            kernel = FakeKernel({'/dev/cec0': (caps(capabilities=capability), physical)})
            with self.assertRaises(cec.Unavailable):
                cec.choose_adapter(kernel, paths=list(kernel.devices))
            self.assertEqual(kernel.closed, [100])

    def test_auto_skips_unreadable_adapter_but_explicit_access_error_is_fatal(self):
        devices = {'/dev/cec0': (caps(), 0x1000), '/dev/cec1': (caps(), 0x2000)}
        for open_error, caps_error in [({'/dev/cec0': errno.EACCES}, {}), ({}, {100: errno.EACCES})]:
            kernel = FakeKernel(dict(devices))
            kernel.open_errors, kernel.caps_errors = open_error, caps_error
            selected = cec.choose_adapter(kernel, paths=list(kernel.devices))
            self.assertEqual(selected.path, '/dev/cec1')
            self.assertEqual(kernel.configurations, [])
            self.assertEqual(kernel.closed, [100] if caps_error else [])
            kernel.close(selected.fd)
        kernel = FakeKernel(dict(devices))
        kernel.open_errors = {'/dev/cec0': errno.EACCES, '/dev/cec1': errno.EPERM}
        with self.assertRaises(OSError) as raised:
            cec.choose_adapter(kernel, paths=list(kernel.devices))
        self.assertEqual(raised.exception.errno, errno.EACCES)
        kernel = FakeKernel(dict(devices))
        kernel.open_errors = {'/dev/cec0': errno.EACCES}
        with self.assertRaises(OSError) as raised:
            cec.choose_adapter(kernel, '/dev/cec0')
        self.assertEqual(raised.exception.errno, errno.EACCES)
        self.assertEqual(kernel.opened, [])

    def test_explicit_auto_uses_same_unique_tx_selection(self):
        kernel = FakeKernel()
        selected = cec.choose_adapter(kernel, 'auto', paths=list(kernel.devices))
        self.assertEqual(selected.path, '/dev/cec0')
        kernel.close(selected.fd)

    def test_changed_physical_address_during_claim_never_becomes_ready(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        original = kernel.ioctl
        def disconnect(fd, operation, buffer, mutate):
            result = original(fd, operation, buffer, mutate)
            if operation == cec.S_LOG:
                kernel.devices['/dev/cec0'] = (caps(), 0xffff)
            return result
        kernel.ioctl = disconnect
        follower.register()
        follower.drain_events()
        self.assertEqual(follower.mask, 0)
        self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['unavailable'])
        follower.close()
        self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)

    def test_rc_passthrough_readback_is_rejected(self):
        kernel = FakeKernel()
        follower = kernel.follower()
        original = kernel.ioctl
        def force_passthrough(fd, operation, buffer, mutate):
            result = original(fd, operation, buffer, mutate)
            if operation == cec.S_LOG and kernel.logs.num_log_addrs:
                kernel.logs.flags = 2
            return result
        kernel.ioctl = force_passthrough
        with self.assertRaisesRegex(cec.Unavailable, 'passthrough'):
            follower.register()
        follower.close()

    def test_invalid_explicit_path_never_opens_anything(self):
        kernel = FakeKernel()
        for value in ['/tmp/cec0', '/dev/cec0/../secret', '/dev/cec0\n', '/dev/cecX']:
            with self.assertRaises(cec.Unavailable):
                cec.choose_adapter(kernel, value)
        self.assertEqual(kernel.opened, [])

    def test_claim_is_exclusive_playback_without_rc_passthrough(self):
        kernel = FakeKernel()
        follower = kernel.follower()
        follower.register()
        wanted = kernel.configurations[0]
        self.assertEqual((wanted.cec_version, wanted.num_log_addrs, wanted.vendor_id, wanted.flags), (5, 1, 0xffffffff, 0))
        self.assertEqual(wanted.osd_name, b'SingZ Box')
        self.assertEqual((wanted.primary_device_type[0], wanted.log_addr_type[0]), (4, 3))
        self.assertEqual(follower.mask, 1 << 4)
        follower.close()
        self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)
        self.assertEqual(kernel.closed, [100])

    def test_existing_registration_is_never_cleared(self):
        kernel = FakeKernel()
        kernel.logs.num_log_addrs, kernel.logs.log_addr_mask = 1, 1 << 8
        kernel.logs.osd_name = b'Other player'
        follower = kernel.follower()
        with self.assertRaisesRegex(cec.Unavailable, 'another application'):
            follower.register()
        follower.close()
        self.assertEqual(kernel.configurations, [])
        self.assertEqual(kernel.logs.osd_name, b'Other player')

    def test_orphaned_own_registration_is_reclaimed_after_exclusive_lock(self):
        kernel = FakeKernel()
        old = kernel.follower()
        old.register()
        # SIGKILL closes the descriptor without running Follower.close(). The
        # adapter's address registration is global and survives that close.
        kernel.close(old.adapter.fd)
        replacement = kernel.follower()
        replacement.register()
        self.assertEqual([v.num_log_addrs for v in kernel.configurations], [1, 0, 1])
        self.assertEqual(replacement.mask, 1 << 4)
        replacement.close()
        self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)

    def test_similar_foreign_registrations_are_not_reclaimed(self):
        mutations = [lambda v: setattr(v, 'vendor_id', 123),
                     lambda v: setattr(v, 'cec_version', 6),
                     lambda v: setattr(v, 'flags', 2),
                     lambda v: setattr(v, 'num_log_addrs', 2),
                     lambda v: v.primary_device_type.__setitem__(0, 3),
                     lambda v: v.log_addr_type.__setitem__(0, 4),
                     lambda v: setattr(v, 'log_addr_mask', 1 << 8),
                     lambda v: setattr(v, 'osd_name', b'Other player')]
        for mutate in mutations:
            with self.subTest(mutation=mutate):
                kernel = FakeKernel()
                old = kernel.follower()
                old.register()
                kernel.close(old.adapter.fd)
                mutate(kernel.logs)
                original = bytes(kernel.logs)
                kernel.configurations.clear()
                replacement = kernel.follower()
                with self.assertRaisesRegex(cec.Unavailable, 'another application'):
                    replacement.register()
                replacement.close()
                self.assertEqual(kernel.configurations, [])
                self.assertEqual(bytes(kernel.logs), original)

    def test_active_exclusive_owner_is_not_reclaimed(self):
        kernel = FakeKernel()
        old = kernel.follower()
        old.register()
        replacement = kernel.follower()
        ioctl = kernel.ioctl
        def busy(fd, operation, buffer, mutate):
            if operation == cec.S_MODE:
                raise OSError(errno.EBUSY, 'exclusive owner is still alive')
            return ioctl(fd, operation, buffer, mutate)
        kernel.ioctl = busy
        before = bytes(kernel.logs)
        with self.assertRaises(OSError) as caught:
            replacement.register()
        self.assertEqual(caught.exception.errno, errno.EBUSY)
        replacement.close()
        self.assertEqual(bytes(kernel.logs), before)
        self.assertEqual(len(kernel.configurations), 1)
        kernel.ioctl = ioctl
        old.close()

    def test_pending_claim_waits_without_repeated_address_requests(self):
        kernel = FakeKernel()
        kernel.claim = False
        follower = kernel.follower()
        follower.register()
        for _ in range(50):
            kernel.sleep(0.2)
            follower.drain_events()
        self.assertEqual(follower.mask, 0)
        self.assertEqual(len(kernel.configurations), 1)
        follower.close()
        self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)

    def test_power_status_reply_is_solicited_exact_and_completion_is_authoritative(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.register()
        self.assertEqual(kernel.transmissions, [])
        self.assertEqual(cec.TRANSMIT, cec.ioctl_number(3, 5, cec.Message))
        follower.message(frame([0x04, 0x8f]))
        self.assertEqual(len(kernel.transmissions), 1)
        reply = kernel.transmissions[0]
        self.assertEqual(list(reply.msg[:reply.len]), [0x40, 0x90, 0])
        self.assertEqual((reply.timeout, reply.reply, reply.flags), (0, 0, 0))
        self.assertEqual(follower.telemetry['powerReplyQueued'], 1)
        self.assertEqual(follower.telemetry['powerReplyCompleted'], 0)
        follower.message(frame([0x40, 0x90, 0], sequence=999, tx_status=1, rx_status=0))
        self.assertEqual(follower.telemetry['powerReplyCompleted'], 0)
        follower.message(frame([0x40, 0x90, 0], sequence=1, tx_status=1, rx_status=0))
        self.assertEqual(follower.telemetry['powerReplyCompleted'], 1)
        self.assertEqual(follower.telemetry['lastPowerReplyTxStatus'], 1)
        follower.message(frame([0x04, 0x8f]))
        self.assertEqual(len(kernel.transmissions), 1)  # one/sec, even after completion
        kernel.clock = 1
        follower.message(frame([0x04, 0x8f]))
        follower.message(frame([0x40, 0x90, 0], sequence=2, tx_status=4, rx_status=0))
        self.assertEqual(follower.telemetry['powerReplyFailed'], 1)
        self.assertEqual(follower.telemetry['lastPowerReplyTxStatus'], 4)
        follower.close()

    def test_power_status_rejects_foreign_wrong_address_and_malformed_queries(self):
        kernel = FakeKernel()
        follower = kernel.follower()
        follower.register()
        invalid = [frame([0x54, 0x8f]), frame([0x08, 0x8f]), frame([0x0f, 0x8f]),
                   frame([0x04, 0x8e]), frame([0x04, 0x8f, 0]), frame([0x04]),
                   frame([0x04, 0x8f], rx_status=0), frame([0x04, 0x8f], flags=1),
                   frame([0x04, 0x8f], sequence=1), frame([0x04, 0x8f], tx_status=1)]
        for message in invalid:
            follower.message(message)
        self.assertEqual(kernel.transmissions, [])
        follower.close()

    def test_busy_power_reply_never_breaks_remote_input_and_pending_is_bounded(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.register()
        for error in (errno.EBUSY, errno.EAGAIN, getattr(errno, 'ENONET', 64)):
            kernel.tx_error = error
            follower.message(frame([0x04, 0x8f]))
            follower.message(frame([0x04, 0x44, 1]))
            follower.message(frame([0x04, 0x45]))
            kernel.clock += 1
        self.assertEqual(follower.telemetry['powerReplyErrors'], 3)
        self.assertEqual(len(output), 6)
        kernel.tx_error = None
        follower.message(frame([0x04, 0x8f]))
        kernel.clock += 1
        follower.message(frame([0x04, 0x8f]))
        self.assertEqual(len(kernel.transmissions), 1)  # outstanding reply not stacked
        kernel.clock += 1
        follower.message(frame([0x04, 0x8f]))
        self.assertEqual(len(kernel.transmissions), 2)
        self.assertEqual(follower.telemetry['powerReplyExpired'], 1)
        follower.close()

    def test_bounded_prefilter_telemetry_and_topology(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.register()
        follower.report_telemetry(force=True)
        follower.message(frame([0x54, 0x44, 1]))
        follower.message(frame([0x08, 0x44, 1]))
        follower.message(frame([0x04, 0x44, 1]))
        follower.message(frame([0x04, 0x45]))
        follower.message(frame([0x04, 0x44], rx_status=0))
        event = cec.Event()
        event.event, event.state_change.phys_addr, event.state_change.log_addr_mask = 1, 0x1000, 1 << 4
        kernel.events.append(event)
        follower.drain_events()
        follower.report_telemetry()
        self.assertEqual(len([v for v in output if v['type'] == 'telemetry']), 1)
        kernel.clock = 5
        follower.report_telemetry()
        report = output[-1]
        self.assertEqual(report['received'], 5)
        self.assertEqual((report['acceptedPress'], report['acceptedRelease']), (1, 1))
        self.assertEqual((report['rejectedInitiator'], report['rejectedDestination'], report['rejectedFormat']), (1, 1, 1))
        self.assertEqual(report['lastRx'], dict(initiator=0, destination=4, opcode=0x44, length=2, rxStatus=0))
        self.assertEqual(report['lastStateChange'], dict(physicalAddress=0x1000, logicalAddressMask=1 << 4))
        self.assertEqual(len(kernel.configurations), 1)  # unchanged topology never reclaims
        event.state_change.log_addr_mask = 1 << 8
        kernel.events.append(event)
        kernel.logs.log_addr[0], kernel.logs.log_addr_mask = 8, 1 << 8
        follower.drain_events()
        self.assertEqual(follower.mask, 1 << 8)
        self.assertEqual(len(kernel.configurations), 1)
        follower.close()

    def test_frames_filter_foreign_and_malformed(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.mask = 1 << 4
        invalid = [frame([0x14, 0x44, 1]), frame([0x08, 0x44, 1]), frame([0x0f, 0x44, 1]),
                   frame([0x04, 0x44]), frame([0x04, 0x45, 1]), frame([0x04, 0x36]),
                   frame([0x04, 0x44, 1], sequence=1), frame([0x04, 0x44, 1], tx_status=1),
                   frame([0x04, 0x44, 1], rx_status=0), frame([0x04, 0x44, 1], flags=1)]
        for message in invalid:
            follower.message(message)
        self.assertEqual(output, [])
        follower.close()

    def test_kernel_receive_timestamp_is_preserved_without_float_rounding(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.mask = 1 << 4
        follower.message(frame([0x04, 0x44, 1], rx_ts=1234567890123456789))
        self.assertEqual(output[0]['receivedAtNs'], '1234567890123456789')
        follower.close()

    def test_repeat_change_and_release_preserve_real_key_sequence(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.mask = 1 << 4
        for message in ([0x04, 0x44, 1], [0x04, 0x44, 1], [0x04, 0x44, 255], [0x04, 0x45], [0x04, 0x45]):
            follower.message(frame(message))
        self.assertEqual([(v['code'], v['pressed']) for v in output], [(1, True), (1, True), (1, False), (255, True), (255, False)])
        follower.close()

    def test_disconnect_and_lost_events_release_held_key_in_place(self):
        for changed in (True, False):
            kernel, output = FakeKernel(), []
            follower = kernel.follower(output)
            follower.register()
            follower.message(frame([0x04, 0x44, 2]))
            event = cec.Event()
            if changed:
                event.event, event.state_change.phys_addr = 1, 0xffff
                kernel.logs.log_addr_mask = 0  # Kernel drops the mask on HDMI disconnect.
                kernel.devices['/dev/cec0'] = (caps(), 0xffff)
            else:
                event.event = 2
            kernel.events.append(event)
            follower.drain_events()
            self.assertEqual([v for v in output if v['type'] == 'key'][-1], {'type': 'key', 'code': 2, 'pressed': False})
            self.assertEqual(kernel.closed, [])
            self.assertEqual(len(kernel.configurations), 1)
            follower.close()
            self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)

    def test_cleanup_does_not_clear_replacement_configuration(self):
        kernel = FakeKernel()
        follower = kernel.follower()
        follower.register()
        kernel.logs.osd_name = b'Other owner'
        follower.close()
        self.assertEqual(len(kernel.configurations), 1)

    def run_scripted(self, kernel, steps, output):
        follower = kernel.follower(output)
        class Poll:
            rounds = 0
            def register(self, fd, flags):
                self.fd = fd
            def poll(self, timeout):
                assert timeout == 200
                kernel.sleep(timeout / 1000)
                step = steps[self.rounds]
                self.rounds += 1
                step(follower)
                return [(self.fd, select.POLLIN | select.POLLPRI)]
        poll = Poll()
        try:
            follower.run(lambda: poll.rounds == len(steps), lambda: poll)
        finally:
            follower.close()
        self.assertEqual(kernel.opened, ['/dev/cec0'])
        self.assertEqual(kernel.closed, [100])
        return follower

    def test_hotplug_cycles_keep_one_process_and_descriptor_and_recover_within_budget(self):
        for invalid in (0, 0xffff):
            for retained in (True, False):
                with self.subTest(invalid=invalid, retained=retained):
                    kernel, output, latencies = FakeKernel(), [], []
                    returned_at = [None]
                    def lose(follower):
                        kernel.devices['/dev/cec0'] = (caps(), invalid)
                        if retained:
                            kernel.logs.log_addr_mask = 0
                        else:
                            kernel.logs = cec.LogAddrs()
                        event = cec.Event()
                        event.event, event.state_change.phys_addr = 1, invalid
                        kernel.events.append(event)
                    def restore(follower):
                        # The address becomes valid just after the preceding poll.
                        returned_at[0] = kernel.clock - 0.199
                        kernel.devices['/dev/cec0'] = (caps(), 0x2000)
                        kernel.messages.append(frame([0x04, 0x44, 1]))
                    def observe(follower):
                        latencies.append(kernel.clock - 0.2 - returned_at[0])
                        self.assertEqual(follower.mask, 1 << 4)
                        self.assertTrue(any(v.get('pressed') for v in output[-4:]))
                    self.run_scripted(kernel, [lose, lose, restore, observe, lambda _: None], output)
                    self.assertLessEqual(max(latencies), 2)
                    self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['ready', 'unavailable', 'ready'])
                    self.assertEqual([v.num_log_addrs for v in kernel.configurations], [1, 0, 1, 0] if retained else [1, 1, 0])
                    print('fake-kernel recovery latency: %.0f ms' % (max(latencies) * 1000))

    def test_cold_disconnected_start_waits_then_claims_on_same_descriptor(self):
        for invalid in (0, 0xffff):
            kernel, output = FakeKernel({'/dev/cec0': (caps(), invalid)}), []
            def waiting(follower):
                self.assertEqual(kernel.configurations, [])
            def connect(follower):
                kernel.devices['/dev/cec0'] = (caps(), 0x1000)
                kernel.messages.append(frame([0x04, 0x44, 2]))
            self.run_scripted(kernel, [waiting, waiting, connect, lambda _: None], output)
            self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['unavailable', 'ready'])
            self.assertTrue(any(v.get('pressed') for v in output))
            self.assertEqual([v.num_log_addrs for v in kernel.configurations], [1, 0])

    def test_real_poll_latency_from_valid_address_to_usable_remote(self):
        kernel = FakeKernel({'/dev/cec0': (caps(), 0xffff)})
        stamps = {}
        def output(value):
            if value.get('pressed'):
                stamps['press'] = time.monotonic()
        follower = kernel.follower()
        follower.output, follower.clock, follower.sleep = output, time.monotonic, time.sleep
        def connect():
            stamps['valid'] = time.monotonic()
            kernel.devices['/dev/cec0'] = (caps(), 0x1000)
            kernel.messages.append(frame([0x04, 0x44, 1]))
        class Poll:
            def register(self, fd, flags):
                pass
            def poll(self, timeout):
                time.sleep(timeout / 1000)
                return []  # Recovery must also work without any driver event.
        timer = threading.Timer(0.01, connect)
        start = time.monotonic()
        timer.start()
        try:
            follower.run(lambda: 'press' in stamps or time.monotonic() - start > 2, Poll)
            self.assertIn('press', stamps)
            latency = stamps['press'] - stamps['valid']
            self.assertGreaterEqual(latency, 0)
            self.assertLessEqual(latency, 2)
            print('real 200 ms poll, fake-kernel valid-address-to-key: %.1f ms' % (latency * 1000))
        finally:
            timer.join()
            follower.close()
        self.assertEqual(kernel.opened, ['/dev/cec0'])
        self.assertEqual(kernel.closed, [100])

    def test_busy_retained_kernel_claim_waits_then_accepts_kernel_completion(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        follower.register()
        kernel.logs.log_addr_mask = 0
        original = kernel.ioctl
        def busy(fd, operation, buffer, mutate):
            if operation == cec.S_LOG:
                raise OSError(errno.EBUSY, 'kernel is configuring')
            return original(fd, operation, buffer, mutate)
        kernel.ioctl = busy
        follower.drain_events()
        self.assertEqual(follower.mask, 0)
        for _ in range(10):
            follower.drain_events()
        self.assertEqual(len(kernel.configurations), 1)
        kernel.logs.log_addr[0], kernel.logs.log_addr_mask = 11, 1 << 11
        follower.drain_events()
        self.assertEqual(follower.mask, 1 << 11)
        self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['unavailable', 'ready'])
        kernel.ioctl = original
        follower.close()

    def test_kernel_cleared_pending_request_is_reclaimed_without_poll_rate_retries(self):
        kernel = FakeKernel()
        kernel.claim = False
        follower = kernel.follower()
        follower.register()
        kernel.logs = cec.LogAddrs()
        for _ in range(4):
            kernel.sleep(0.2)
            follower.drain_events()
        self.assertEqual(len(kernel.configurations), 1)
        kernel.claim = True
        kernel.sleep(0.2)
        follower.drain_events()
        self.assertEqual(follower.mask, 1 << 4)
        self.assertEqual(len(kernel.configurations), 2)
        follower.close()

    def test_hpd_loss_between_state_read_and_claim_waits_instead_of_exiting(self):
        for error in (errno.EINVAL, getattr(errno, 'ENONET', 64)):
            kernel, output = FakeKernel(), []
            follower = kernel.follower(output)
            original = kernel.ioctl
            def lose(fd, operation, buffer, mutate):
                if operation == cec.S_LOG:
                    kernel.devices['/dev/cec0'] = (caps(), 0xffff)
                    raise OSError(error, 'physical address disappeared')
                return original(fd, operation, buffer, mutate)
            kernel.ioctl = lose
            follower.register()
            follower.drain_events()
            self.assertEqual(follower.mask, 0)
            self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['unavailable'])
            self.assertEqual(kernel.closed, [])
            kernel.ioctl = original
            kernel.devices['/dev/cec0'] = (caps(), 0x1000)
            follower.drain_events()
            self.assertEqual(follower.mask, 1 << 4)
            follower.close()

    def test_lost_events_resync_cleared_registration_and_playback_address_changes(self):
        for lost_event, dropped in [(2, 0), (1, 2)]:
            kernel, output = FakeKernel(), []
            def lost(follower):
                kernel.logs = cec.LogAddrs()
                event = cec.Event()
                event.event, event.flags = lost_event, dropped
                kernel.events.append(event)
            def move(follower):
                self.assertEqual(follower.mask, 1 << 4)
                kernel.logs.log_addr[0], kernel.logs.log_addr_mask = 8, 1 << 8
                event = cec.Event()
                event.event, event.state_change.phys_addr, event.state_change.log_addr_mask = 1, 0x2000, 1 << 8
                kernel.events.append(event)
                kernel.devices['/dev/cec0'] = (caps(), 0x2000)
                kernel.messages += [frame([0x04, 0x44, 1]), frame([0x08, 0x44, 2])]
            def observe(follower):
                self.assertEqual(follower.mask, 1 << 8)
                self.assertEqual([v['code'] for v in output if v.get('pressed')], [2])
                self.assertEqual([v.num_log_addrs for v in kernel.configurations], [1, 1])
            self.run_scripted(kernel, [lost, move, observe, lambda _: None], output)

    def test_fifty_hotplug_cycles_do_not_grow_helper_memory_or_descriptors(self):
        kernel = FakeKernel()
        follower = kernel.follower()
        follower.register()
        def cycle():
            kernel.devices['/dev/cec0'] = (caps(), 0xffff)
            kernel.logs.log_addr_mask = 0
            event = cec.Event()
            event.event, event.state_change.phys_addr = 1, 0xffff
            kernel.events.append(event)
            follower.drain_events()
            kernel.devices['/dev/cec0'] = (caps(), 0x1000)
            follower.drain_events()
            self.assertEqual(follower.mask, 1 << 4)
            # Test receipt lists grow by design; exclude them from live memory.
            kernel.operations.clear()
            kernel.configurations.clear()
        tracemalloc.start()
        try:
            cycle()
            gc.collect()
            before = tracemalloc.take_snapshot()
            for _ in range(50):
                cycle()
            gc.collect()
            after = tracemalloc.take_snapshot()
            def helper_bytes(snapshot):
                return sum(s.size for s in snapshot.statistics('filename') if s.traceback[0].filename == spec.origin)
            growth = helper_bytes(after) - helper_bytes(before)
            self.assertLessEqual(growth, 0)
            self.assertEqual(kernel.opened, ['/dev/cec0'])
            self.assertEqual(kernel.closed, [])
            print('50 cycles: helper live allocation growth=%d bytes; descriptors=1' % growth)
        finally:
            tracemalloc.stop()
            follower.close()
        self.assertEqual(kernel.closed, [100])

    def test_pollerr_hpd_low_and_missing_events_wait_without_busy_loop(self):
        kernel, output = FakeKernel(), []
        follower = kernel.follower(output)
        class Poll:
            rounds = 0
            def register(self, fd, flags):
                self.fd = fd
            def poll(self, timeout):
                self.rounds += 1
                kernel.devices['/dev/cec0'] = (caps(), 0xffff)
                kernel.logs.log_addr_mask = 0
                event = cec.Event()
                event.event = 5  # HPD low does not mean the device vanished.
                kernel.events.append(event)
                return [(self.fd, select.POLLERR | select.POLLHUP)]
        poll = Poll()
        follower.run(lambda: poll.rounds == 6, lambda: poll)
        self.assertAlmostEqual(kernel.clock, 1.0)
        self.assertEqual([v['state'] for v in output if v['type'] == 'status'], ['ready', 'unavailable'])
        self.assertEqual(len(kernel.configurations), 1)
        follower.close()

    def test_main_vanished_foreign_and_internal_error_keep_exit_codes(self):
        for error, code in [(errno.ENODEV, 2), (errno.ENXIO, 2), (errno.EBUSY, 2), (errno.EIO, 1), ('foreign', 2)]:
            with self.subTest(error=error):
                kernel = FakeKernel()
                if error == 'foreign':
                    kernel.logs.num_log_addrs, kernel.logs.osd_name = 1, b'Foreign'
                else:
                    original = kernel.ioctl
                    def fail(fd, operation, buffer, mutate):
                        if operation == cec.S_MODE:
                            raise OSError(error, 'injected')
                        return original(fd, operation, buffer, mutate)
                    kernel.ioctl = fail
                output = io.StringIO()
                old_term, old_int = signal.getsignal(signal.SIGTERM), signal.getsignal(signal.SIGINT)
                try:
                    with patch.object(cec.sys, 'platform', 'linux'), patch.object(cec, 'Kernel', return_value=kernel), patch.object(cec.glob, 'glob', return_value=['/dev/cec0']), contextlib.redirect_stdout(output):
                        self.assertEqual(cec.main([]), code)
                finally:
                    signal.signal(signal.SIGTERM, old_term)
                    signal.signal(signal.SIGINT, old_int)
                self.assertEqual(json.loads(output.getvalue())['state'], 'error' if code == 1 else 'unavailable')
                self.assertEqual(kernel.configurations, [])
                self.assertEqual(kernel.closed, [100])

    def test_main_sigterm_releases_and_deregisters_without_hardware(self):
        kernel = FakeKernel()
        kernel.messages = [frame([0x04, 0x44, 1])]
        class Poll:
            rounds = 0
            def register(self, fd, flags):
                self.fd = fd
            def poll(self, timeout):
                assert timeout <= 200
                self.rounds += 1
                if self.rounds == 2:
                    os.kill(os.getpid(), signal.SIGTERM)
                return [(self.fd, select.POLLIN)]
        output = io.StringIO()
        old_term, old_int = signal.getsignal(signal.SIGTERM), signal.getsignal(signal.SIGINT)
        try:
            with patch.object(cec.sys, 'platform', 'linux'), patch.object(cec, 'Kernel', return_value=kernel), patch.object(cec.glob, 'glob', return_value=['/dev/cec0']), patch.object(cec.select, 'poll', Poll), contextlib.redirect_stdout(output):
                self.assertEqual(cec.main([]), 0)
        finally:
            signal.signal(signal.SIGTERM, old_term)
            signal.signal(signal.SIGINT, old_int)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(len([v for v in events if v['type'] == 'telemetry']), 1)
        self.assertEqual([v for v in events if v['type'] != 'telemetry'], [{'type': 'status', 'state': 'ready', 'detail': 'TV remote connected.'}, {'type': 'key', 'code': 1, 'pressed': True}, {'type': 'key', 'code': 1, 'pressed': False}])
        self.assertEqual(kernel.configurations[-1].num_log_addrs, 0)
        self.assertEqual(kernel.closed, [100])

    def test_status_json_detail_bound(self):
        output = []
        cec.status(output.append, 'error', 'x' * 300 + '\nmore')
        self.assertEqual(len(output[0]['detail']), 240)
        self.assertNotIn('\n', output[0]['detail'])


class TopologyTests(unittest.TestCase):
    def run_main(self, kernel, step=None, wait=None, args=None, collect=None):
        output, followers = [], []
        def emit(value):
            output.append((kernel.clock, value))
            if collect:
                collect(value)
        real_follower = cec.Follower
        def create(kernel, adapter):
            follower = real_follower(kernel, adapter, output=emit, clock=lambda: kernel.clock, sleep=kernel.sleep)
            followers.append(follower)
            return follower
        class Poll:
            rounds = 0
            def register(self, fd, flags):
                self.fd = fd
            def poll(self, timeout):
                assert timeout == 200
                kernel.sleep(0.2)
                self.rounds += 1
                if step:
                    step(self.rounds, followers[-1])
                elif self.rounds == 1:
                    kernel.messages.append(frame([0x04, 0x44, 1]))
                else:
                    os.kill(os.getpid(), signal.SIGTERM)
                assert self.rounds < 200, 'bounded fake poll loop'
                return [(self.fd, select.POLLIN)]
        def sleep(seconds):
            self.assertEqual(seconds, 0.2)
            kernel.sleep(seconds)
            if wait:
                wait()
            self.assertLess(kernel.clock, 15, 'bounded initial discovery')
        old_term, old_int = signal.getsignal(signal.SIGTERM), signal.getsignal(signal.SIGINT)
        try:
            with patch.object(cec.sys, 'platform', 'linux'), patch.object(cec, 'Kernel', return_value=kernel), patch.object(cec.glob, 'glob', side_effect=lambda _: list(kernel.devices)), patch.object(cec, 'Follower', side_effect=create), patch.object(cec.select, 'poll', Poll), patch.object(cec.time, 'sleep', sleep), patch.object(cec, 'emit', emit):
                code = cec.main(args or [])
        finally:
            signal.signal(signal.SIGTERM, old_term)
            signal.signal(signal.SIGINT, old_int)
        self.assertEqual(kernel.live, set())
        return code, output, followers

    def test_real_topology_cold_start_selects_connected_transmitter(self):
        kernel = TopologyKernel()
        code, output, followers = self.run_main(kernel)
        self.assertEqual(code, 0)
        self.assertEqual([f.adapter.path for f in followers], ['/dev/cec0'])
        self.assertEqual([v['state'] for _, v in output if v['type'] == 'status'], ['ready'])
        self.assertTrue(any(v.get('pressed') for _, v in output))
        self.assertEqual(kernel.configured_fds, [100, 100])

    def test_mirrored_topology_selects_second_transmitter(self):
        kernel = TopologyKernel(0xffff, 0x2000)
        code, output, followers = self.run_main(kernel)
        self.assertEqual(code, 0)
        self.assertEqual([f.adapter.path for f in followers], ['/dev/cec1'])
        self.assertEqual([v['state'] for _, v in output if v['type'] == 'status'], ['ready'])
        self.assertTrue(any(v.get('pressed') for _, v in output))
        self.assertEqual(kernel.configured_fds, [101, 101])

    def test_disconnected_topology_waits_without_fds_then_recovers_within_budget(self):
        for invalid in (0, 0xffff):
            kernel = TopologyKernel(invalid, 0xffff)
            scans = [0]
            def wait():
                self.assertEqual(kernel.live, set())
                self.assertEqual(kernel.configurations, [])
                scans[0] += 1
                if scans[0] == 50:
                    kernel.physical('/dev/cec1', 0x2000)
            code, output, followers = self.run_main(kernel, wait=wait)
            self.assertEqual(code, 0)
            self.assertEqual(scans[0], 50)
            self.assertEqual([f.adapter.path for f in followers], ['/dev/cec1'])
            self.assertEqual([v['state'] for _, v in output if v['type'] == 'status'], ['unavailable', 'ready'])
            self.assertEqual(output[0][1]['detail'], 'Waiting for a connected HDMI CEC output.')
            ready = next(t for t, v in output if v.get('state') == 'ready')
            press = next(t for t, v in output if v.get('pressed'))
            self.assertLessEqual(ready - 10, 0.2)
            self.assertLessEqual(press - 10, 0.4)
            self.assertEqual(kernel.peak_open, 3)  # Only bounded discovery snapshots.
            print('multi-output discovery recovery: %.0f ms' % ((press - 10) * 1000))

    def test_two_connected_transmitters_still_fail_closed(self):
        kernel = TopologyKernel(0x1000, 0x2000)
        code, output, followers = self.run_main(kernel)
        self.assertEqual(code, 2)
        self.assertEqual(followers, [])
        self.assertIn('Multiple', output[-1][1]['detail'])
        self.assertEqual(kernel.configurations, [])

    def test_cable_move_exits_clearly_and_next_start_binds_new_output(self):
        kernel = TopologyKernel()
        def move(rounds, follower):
            kernel.physical('/dev/cec0', 0xffff)
            kernel.registrations[100].log_addr_mask = 0
            kernel.physical('/dev/cec1', 0x2000)
        code, output, followers = self.run_main(kernel, step=move)
        self.assertEqual(code, 2)
        self.assertEqual([f.adapter.path for f in followers], ['/dev/cec0'])
        self.assertEqual(output[-1][1]['detail'], 'HDMI CEC output moved; restarting input discovery.')
        self.assertEqual(kernel.configured_fds, [100, 100])
        code, output, followers = self.run_main(kernel)
        self.assertEqual(code, 0)
        self.assertEqual([f.adapter.path for f in followers], ['/dev/cec1'])
        self.assertTrue(any(v.get('pressed') for _, v in output))
        self.assertEqual(kernel.configured_fds, [100, 100, 101, 101])

    def test_explicit_disconnected_adapter_waits_without_following_other_output(self):
        kernel = TopologyKernel()
        def step(rounds, follower):
            self.assertEqual(follower.adapter.path, '/dev/cec1')
            self.assertEqual(kernel.live, {101})
            if rounds == 3:
                kernel.physical('/dev/cec1', 0x2000)
            elif rounds == 4:
                kernel.messages.append(frame([0x04, 0x44, 1]))
            elif rounds == 5:
                os.kill(os.getpid(), signal.SIGTERM)
        code, output, followers = self.run_main(kernel, step=step, args=['--device', '/dev/cec1'])
        self.assertEqual(code, 0)
        self.assertEqual([v['state'] for _, v in output if v['type'] == 'status'], ['unavailable', 'ready'])
        self.assertTrue(any(v.get('pressed') for _, v in output))
        self.assertEqual(set(kernel.opened), {'/dev/cec1'})

    def test_never_leaves_valid_bound_output_when_second_output_connects(self):
        kernel = TopologyKernel()
        def step(rounds, follower):
            kernel.physical('/dev/cec1', 0x2000)
            self.assertEqual(kernel.live, {100})
            self.assertEqual(follower.adapter.path, '/dev/cec0')
            if rounds == 50:
                os.kill(os.getpid(), signal.SIGTERM)
        code, output, followers = self.run_main(kernel, step=step)
        self.assertEqual(code, 0)
        self.assertEqual(len(followers), 1)
        self.assertEqual(len(kernel.opened), 3)  # No rescans while bound output is valid.
        self.assertEqual(kernel.configured_fds, [100, 100])

    def test_retains_bound_output_that_becomes_valid_during_rescan(self):
        kernel = TopologyKernel()
        adapter = cec.choose_adapter(kernel, paths=list(kernel.devices))
        kernel.physical('/dev/cec0', 0xffff)
        kernel.physical('/dev/cec1', 0x2000)
        original = kernel.ioctl
        reads = [0]
        def reconnect(fd, operation, buffer, mutate):
            if fd == adapter.fd and operation == cec.G_PHYS:
                reads[0] += 1
                if reads[0] == 2:
                    kernel.physical('/dev/cec0', 0x1000)
            return original(fd, operation, buffer, mutate)
        kernel.ioctl = reconnect
        selected = cec.choose_adapter(kernel, paths=list(kernel.devices), bound=adapter)
        self.assertEqual(selected.fd, adapter.fd)
        self.assertEqual(reads[0], 2)
        self.assertEqual(kernel.live, {100})
        self.assertEqual(kernel.configurations, [])
        kernel.close(adapter.fd)

    def test_fifty_cycles_keep_selected_descriptor_and_no_helper_memory_growth(self):
        kernel = TopologyKernel()
        adapter = cec.choose_adapter(kernel, paths=list(kernel.devices))
        follower = cec.Follower(kernel, adapter, output=lambda _: None, clock=lambda: kernel.clock, sleep=kernel.sleep)
        follower.register()
        def cycle():
            kernel.physical('/dev/cec0', 0xffff)
            kernel.registrations[100].log_addr_mask = 0
            follower.drain_events()
            self.assertIsNone(cec.choose_adapter(kernel, paths=list(kernel.devices), bound=adapter))
            self.assertEqual(kernel.live, {100})
            kernel.physical('/dev/cec0', 0x1000)
            follower.drain_events()
            self.assertEqual(follower.mask, 1 << 4)
            self.assertEqual(kernel.live, {100})
            for receipt in (kernel.operations, kernel.configurations, kernel.configured_fds, kernel.opened, kernel.closed):
                receipt.clear()
        tracemalloc.start()
        try:
            cycle()
            gc.collect()
            before = tracemalloc.take_snapshot()
            for _ in range(50):
                cycle()
            gc.collect()
            after = tracemalloc.take_snapshot()
            def helper_bytes(snapshot):
                return sum(s.size for s in snapshot.statistics('filename') if s.traceback[0].filename == spec.origin)
            growth = helper_bytes(after) - helper_bytes(before)
            self.assertLessEqual(growth, 0)
            print('50 multi-output cycles: helper live allocation growth=%d bytes; selected descriptors=1' % growth)
        finally:
            tracemalloc.stop()
            follower.close()
        self.assertEqual(kernel.live, set())


if __name__ == '__main__':
    unittest.main()
