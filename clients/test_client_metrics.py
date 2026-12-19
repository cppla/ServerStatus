import io
import json
import os
import runpy
import sys
import threading
import time
import types
import unittest
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock


CLIENT_DIR = Path(__file__).resolve().parent


def load_client(filename):
    if filename == "client-psutil.py" and "psutil" not in sys.modules:
        try:
            __import__("psutil")
        except ImportError:
            sys.modules["psutil"] = types.ModuleType("psutil")
    return runpy.run_path(str(CLIENT_DIR / filename))


class ClientMetricTests(unittest.TestCase):
    def test_traffic_checkpoint_requires_same_boot_scope_and_valid_readings(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            client = load_client(filename)
            start = client['initial_traffic_checkpoint']
            current = dict(boot_id="boot", explicit=False, uptime=120, counters={"i2": (90, 180)})
            valid = dict(current, uptime=110, counters={"i2": [50, 80]})
            with self.subTest(filename=filename), mock.patch.dict(start.__globals__, capture_traffic_checkpoint=lambda:current):
                with mock.patch.dict(os.environ, TRAFFIC_CHECKPOINT=json.dumps(valid)):
                    self.assertEqual(start(), valid)
                for bad in [None, [], dict(valid, explicit=True), dict(valid, boot_id="other"),
                            dict(valid, uptime=121), dict(valid, uptime=True), dict(valid, extra=1),
                            dict(valid, counters={"i2": [-1, 2]}), dict(valid, counters={"i2": [50, 190]}),
                            dict(valid, counters={"i3": [0, 0]}), dict(valid, counters={"i2": [0, None]})]:
                    with mock.patch.dict(os.environ, TRAFFIC_CHECKPOINT=json.dumps(bad)), mock.patch("builtins.print"):
                        self.assertEqual(start(), current)
                with mock.patch.dict(os.environ, TRAFFIC_CHECKPOINT="broken"), mock.patch("builtins.print"):
                    self.assertEqual(start(), current)
            with mock.patch.dict(start.__globals__, capture_traffic_checkpoint=mock.Mock(side_effect=OSError())):
                self.assertIsNone(start())

    def test_stable_linux_indexes_and_explicit_exclusions(self):
        def sample(bridges, excluded):
            excluded.add("tun0")
            return {"wan": (17, 23)}

        for filename in ("client-linux.py", "client-psutil.py"):
            client = load_client(filename)
            report = client["add_network_traffic"]
            indexes = [(12, "wan"), (14, "tun0")]
            with self.subTest(filename=filename), mock.patch.object(sys, "platform", "linux"), \
                    mock.patch("socket.if_nameindex", return_value=indexes), \
                    mock.patch("socket.if_nametoindex", side_effect=OSError()), \
                    mock.patch.dict(report.__globals__, network_counters=sample, TRAFFIC_BOOT_ID="A",
                                    get_uptime=lambda:120, TRAFFIC_INTERFACES=set()):
                first, second, history = {}, {}, set()
                report(first, history)
                report(second, history)
                self.assertTrue(first["traffic_raw"])
                self.assertEqual(first["traffic_counters"], {"i12": (17, 23)})
                self.assertEqual(first["traffic_excluded"], ["i14"])
                self.assertNotIn("traffic_excluded", second)
                self.assertEqual(client["capture_traffic_checkpoint"](),
                                 {"boot_id":"A", "uptime":120, "explicit":False, "counters":{"i12":(17,23)}})
                with mock.patch("socket.if_nameindex", side_effect=[indexes, [(13, "wan")]]):
                    changed = {}
                    report(changed, history)
                    self.assertTrue(changed["traffic_unavailable"])
                    self.assertNotIn("traffic_raw", changed)
                    self.assertNotIn("traffic_counters", changed)

    def test_psutil_uses_raw_linux_counters_and_serializes_reads(self):
        client = load_client("client-psutil.py")
        active = 0
        maximum_active = 0
        calls = []
        state_lock = threading.Lock()

        def fake_counters(*args, **kwargs):
            nonlocal active, maximum_active
            with state_lock:
                active += 1
                maximum_active = max(maximum_active, active)
                calls.append((args, kwargs))
            time.sleep(0.002)
            with state_lock:
                active -= 1
            return {}

        with mock.patch.object(sys, "platform", "linux"), \
                mock.patch.object(client["psutil"], "net_io_counters", side_effect=fake_counters, create=True):
            with ThreadPoolExecutor(max_workers=12) as executor:
                list(executor.map(lambda _index: client["_get_net_io_counters"](), range(48)))

        self.assertEqual(maximum_active, 1)
        self.assertEqual(len(calls), 48)
        self.assertTrue(all(kwargs == {"pernic": True, "nowrap": False} for _args, kwargs in calls))
        with mock.patch.object(sys, "platform", "win32"), \
                mock.patch.object(client["psutil"], "net_io_counters", create=True) as read:
            client["_get_net_io_counters"]()
            read.assert_called_once_with(pernic=True)

    def test_swapped_names_do_not_import_the_previous_interfaces_bytes(self):
        nic = namedtuple("NIC", "bytes_recv bytes_sent")
        with mock.patch.dict(os.environ, TRAFFIC_INTERFACES="eth0,eth1"):
            client = load_client("client-psutil.py")
        values = {"eth0": nic(1000, 500), "eth1": nic(100, 50)}
        indexes = {"eth0": 2, "eth1": 3}
        with mock.patch.object(sys, "platform", "linux"), \
                mock.patch.object(client["psutil"], "net_io_counters", create=True, return_value=values) as read, \
                mock.patch("socket.if_nametoindex", side_effect=indexes.__getitem__):
            before, after = {}, {}
            client["add_network_traffic"](before)
            values.update(eth0=nic(120, 60), eth1=nic(1030, 515))
            indexes.update(eth0=3, eth1=2)
            client["add_network_traffic"](after)
            self.assertEqual(read.call_args_list, [mock.call(pernic=True, nowrap=False)] * 2)
            self.assertEqual(before["traffic_counters"], {"i2": (1000, 500), "i3": (100, 50)})
            self.assertEqual(after["traffic_counters"], {"i2": (1030, 515), "i3": (120, 60)})

    def test_nonpositive_history_uses_bounded_default(self):
        for name in ("client-linux.py", "client-psutil.py"):
            for value, size in (("0", 100), ("-99", 100), ("7", 7)):
                with self.subTest(client=name, value=value), \
                        mock.patch.dict(os.environ, PING_PACKET_HISTORY_LEN=value), \
                        mock.patch("sys.stderr", new_callable=io.StringIO) as warnings:
                    self.assertEqual(load_client(name)["PING_PACKET_HISTORY_LEN"], size)
                    self.assertEqual("PING_PACKET_HISTORY_LEN" in warnings.getvalue(), int(value) <= 0)

    def test_psutil_totals_exclude_virtual_interfaces(self):
        client = load_client("client-psutil.py")
        counters = namedtuple("Counters", "bytes_sent bytes_recv")
        values = {
            "eth0": counters(500, 1000),
            "ens5": counters(300, 700),
            "wlo1": counters(200, 400),
            "lo": counters(9000, 9000),
            "docker0": counters(8000, 8000),
            "veth123": counters(7000, 7000),
        }
        with mock.patch.object(client["psutil"], "net_io_counters", return_value=values, create=True):
            self.assertEqual(client["liuliang"](), (2100, 1000))

    def test_linux_totals_read_proc_and_exclude_virtual_interfaces(self):
        client = load_client("client-linux.py")
        proc_net_dev = """Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
  eth0: 1000 10 0 0 0 0 0 0 500 5 0 0 0 0 0 0
  ens5: 700 7 0 0 0 0 0 0 300 3 0 0 0 0 0 0
  wlo1: 400 4 0 0 0 0 0 0 200 2 0 0 0 0 0 0
    lo: 9000 9 0 0 0 0 0 0 9000 9 0 0 0 0 0 0
veth123: 8000 8 0 0 0 0 0 0 8000 8 0 0 0 0 0 0
"""
        with mock.patch("builtins.open", mock.mock_open(read_data=proc_net_dev)):
            self.assertEqual(client["liuliang"](), (2100, 1000))

    def test_interface_filter_keeps_wlo_and_excludes_virtual_interfaces(self):
        ignored = (
            "lo", "lo0", "Loopback Pseudo-Interface 1", "tun0", "docker0",
            "veth123", "br-test", "vmbr0", "vnet0", "kube-ipvs0",
        )
        included = ("wlo1", "eth0", "enp3s0", "bond0")

        for filename in ("client-linux.py", "client-psutil.py"):
            with self.subTest(client=filename):
                client = load_client(filename)
                predicate = client["is_ignored_network_interface"]
                self.assertTrue(all(predicate(name) for name in ignored))
                self.assertTrue(all(not predicate(name) for name in included))

    def test_explicit_billable_interfaces_require_a_complete_sample(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            with self.subTest(filename=filename), mock.patch.dict(os.environ, TRAFFIC_INTERFACES=" tun0,eth1,tun0 "):
                client = load_client(filename)
                names = {"tun0", "eth1", "eth0", "lo"}
                self.assertEqual(client["counted_interfaces"](names), {"eth1", "tun0"})
                report_traffic = client["add_network_traffic"]
                samples = [
                    {"tun0": (0, 0), "eth1": (0, 0)},
                    {"eth1": (0, 400)},
                    {"eth1": (0, 450)},
                    {"tun0": (100, 200), "eth1": (0, 500)},
                ]
                reports = []
                with mock.patch.dict(report_traffic.__globals__, network_counters=mock.Mock(side_effect=samples)), \
                        mock.patch("builtins.print") as warn:
                    for _ in samples:
                        report = {"cpu": 25}
                        report_traffic(report)
                        reports.append(report)
                self.assertEqual((reports[0]["network_in"], reports[0]["network_out"]), (0, 0))
                self.assertIs(reports[0]["traffic_explicit"], True)
                self.assertNotIn("traffic_standby", reports[0])
                self.assertEqual(reports[1:3], [{"cpu": 25, "traffic_unavailable": True}] * 2)
                warn.assert_called_once()
                self.assertIn("tun0", warn.call_args[0][0])
                self.assertEqual((reports[3]["network_in"], reports[3]["network_out"]), (100, 700))

    def test_per_interface_details_share_the_total_sample_and_handle_missing_indexes(self):
        counters = {"old": (10, 20), "renamed": (40, 50)}
        for filename in ("client-linux.py", "client-psutil.py"):
            report_traffic = load_client(filename)["add_network_traffic"]
            for platform, indexes, expected in (
                ("linux", [12, OSError()], {"i12": (10, 20), "nrenamed": (40, 50)}),
                ("linux", [12, 12], None),
                ("darwin", [], {"nold": (10, 20), "nrenamed": (40, 50)}),
            ):
                sample = mock.Mock(return_value=counters)
                boot_id = "11111111-2222-3333-4444-555555555555" if platform == "linux" else None
                with self.subTest(filename=filename, platform=platform, expected=expected), \
                        mock.patch.object(sys, "platform", platform), \
                        mock.patch("socket.if_nameindex", return_value=[]), \
                        mock.patch("socket.if_nametoindex", side_effect=indexes), \
                        mock.patch.dict(report_traffic.__globals__, network_counters=sample, TRAFFIC_BOOT_ID=boot_id):
                    report = {}
                    report_traffic(report)
                    sample.assert_called_once_with({}, set())
                    self.assertEqual((report["network_in"], report["network_out"]), (50, 70))
                    self.assertEqual(report.get("traffic_counters"), expected)
                    self.assertEqual(report.get("traffic_boot_id"), boot_id)
                    self.assertEqual(report.get("traffic_unavailable", False), platform == "linux")

    def test_empty_automatic_selection_preserves_other_metrics(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            report_traffic = load_client(filename)["add_network_traffic"]
            with self.subTest(filename=filename), mock.patch("builtins.print"), \
                    mock.patch.dict(report_traffic.__globals__, network_counters=lambda standby, excluded: {}):
                report = {"cpu": 30}
                report_traffic(report)
                self.assertEqual(report, {"cpu": 30, "traffic_unavailable": True})

    def test_standby_bridge_has_its_own_snapshot_and_only_its_direct_counted_ports(self):
        ports = {"br0": ["eth0", "eth1"], "brTenant": ["vlan42"], "br-private": ["eth0"]}
        pairs = {"br0": (155, 255), "eth0": (40, 60), "eth1": (30, 50), "wan": (100, 200),
                 "vlan42": (3, 6), "brTenant": (3, 6), "br-private": (40, 60), "vethGuest": (20, 25)}
        indexes = {name: i for i, name in enumerate(pairs, 2)}
        proc = "".join("{}: {} 0 0 0 0 0 0 0 {} 0 0 0 0 0 0 0\n".format(name, *pair)
                       for name, pair in pairs.items())
        nic = namedtuple("NIC", "bytes_recv bytes_sent")

        def read_bridges(path):
            name = path.split("/")[-2]
            if path.endswith("/brif") and name in ports:
                return ports[name]
            raise FileNotFoundError(path)

        for filename in ("client-linux.py", "client-psutil.py"):
            client = load_client(filename)
            report_traffic = client["add_network_traffic"]
            source = (mock.patch.object(client["psutil"], "net_io_counters", create=True,
                                        return_value={name: nic(*pair) for name, pair in pairs.items()})
                      if "psutil" in client else mock.patch("builtins.open", side_effect=lambda path: io.StringIO(proc)))
            with self.subTest(filename=filename), mock.patch.object(sys, "platform", "linux"), \
                    mock.patch.object(os, "listdir", side_effect=read_bridges), \
                    mock.patch("socket.if_nametoindex", side_effect=indexes.__getitem__), source as read, \
                    mock.patch.dict(report_traffic.__globals__, linux_vlan_parents=lambda _: {"vlan42": "eth0"},
                                    linux_bond_members=lambda _: set()):
                report = {}
                report_traffic(report)
                self.assertEqual((report["network_in"], report["network_out"]), (170, 310))
                self.assertEqual(report["traffic_standby"], {"i2": {"bytes": (155, 255), "ports": ["i3", "i4"]}})
                self.assertEqual(set(report["traffic_counters"]), {"i3", "i4", "i5"})
                self.assertNotIn("traffic_overlap", report)
                self.assertEqual(read.call_count, 1)
                with mock.patch.dict(ports, br0=["eth0", "eth1", "vethGuest"]):
                    mixed = {}
                    report_traffic(mixed)
                    self.assertIn("i2", mixed["traffic_counters"])
                    self.assertNotIn("traffic_standby", mixed)
                    self.assertTrue(mixed["traffic_overlap"])
                with mock.patch.dict(ports, brTenant=["vlan42", "vethGuest"]):
                    indirect = {}
                    report_traffic(indirect)
                    self.assertTrue(indirect["traffic_overlap"])
                    self.assertEqual(set(indirect["traffic_counters"]), {"i3", "i4", "i5", "i7"})
                    self.assertEqual(indirect["traffic_standby"], report["traffic_standby"])
                with mock.patch.dict(report_traffic.__globals__, TRAFFIC_INTERFACES={"eth0"}):
                    explicit = {}
                    report_traffic(explicit)
                    self.assertTrue(explicit["traffic_explicit"])
                    self.assertNotIn("traffic_standby", explicit)
                    self.assertNotIn("traffic_overlap", explicit)

    def test_unreadable_counter_source_preserves_other_metrics(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            client = load_client(filename)
            error = PermissionError("counters unavailable")
            source = (mock.patch.object(client["psutil"], "net_io_counters", side_effect=error, create=True)
                      if "psutil" in client else mock.patch("builtins.open", side_effect=error))
            with self.subTest(filename=filename), source, mock.patch("builtins.print"):
                report = {"cpu": 30}
                client["add_network_traffic"](report)
                self.assertEqual(report, {"cpu": 30, "traffic_unavailable": True})

    def test_linux_totals_keep_one_way_interfaces(self):
        client = load_client("client-linux.py")
        proc_net_dev = """Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
  eth0: 1000 10 0 0 0 0 0 0 0 0 0 0 0 0 0 0
  ens5: 0 0 0 0 0 0 0 0 300 3 0 0 0 0 0 0
"""
        with mock.patch("builtins.open", mock.mock_open(read_data=proc_net_dev)):
            self.assertEqual(client["liuliang"](), (1000, 300))

    def test_network_speed_starts_and_resets_at_zero(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            with self.subTest(client=filename):
                client = load_client(filename)
                speed = client['update_net_speed']
                self.assertEqual(speed({1: (1000, 1000)}, 100.0), (0, 0))
                self.assertEqual(speed({1: (1400, 1300)}, 102.0), (200, 150))
                self.assertEqual(speed({1: (10, 1500)}, 103.0), (0, 200))
                self.assertEqual(speed({1: (5, 4)}, 104.0), (0, 0))

    def test_loss_rate_uses_short_windows_and_keeps_default_warmup(self):
        class EndOfSamples(Exception):
            pass

        for filename in ("client-linux.py", "client-psutil.py"):
            for window, failures in ((10, 40), (30, 40), (100, 40), (100, 0)):
                with self.subTest(client=filename, window=window, failures=failures):
                    client = load_client(filename)
                    probe = client["_ping_thread"]
                    observations = []
                    attempts = [TimeoutError()] * failures + [mock.Mock()] * (45 - failures)

                    def after_probe(_interval):
                        report = {}
                        client["add_probe_metrics"](report)
                        observations.append(report)
                        if len(observations) == len(attempts):
                            raise EndOfSamples

                    with mock.patch.dict(probe.__globals__, PING_PACKET_HISTORY_LEN=window), \
                            mock.patch.object(client["socket"], "create_connection", side_effect=attempts), \
                            mock.patch.object(client["time"], "sleep", side_effect=after_probe), \
                            self.assertRaises(EndOfSamples):
                        probe("::1", "189", 80)

                    warmup = min(31, window)
                    for report in observations:
                        self.assertIn("time_189", report)
                        self.assertNotIn("ping_10010", report)
                        self.assertNotIn("ping_10086", report)
                    for report in observations[:warmup - 1]:
                        self.assertNotIn("ping_189", report)
                    self.assertEqual(observations[warmup - 1]["ping_189"], 100 if failures else 0)
                    for report in observations[warmup - 1:failures]:
                        self.assertEqual(report["ping_189"], 100)
                    expected = (1 - 5 / min(45, window)) * 100 if failures else 0
                    self.assertAlmostEqual(observations[-1]["ping_189"], expected)

    def test_alternate_ip_probe_repeats_with_three_second_reports(self):
        for filename in ("client-linux.py", "client-psutil.py"):
            for family in (4, 6):
                with self.subTest(client=filename, family=family):
                    client = load_client(filename)
                    update = client["update_network_status"]
                    next_check = 0
                    observed = {}
                    with mock.patch.dict(update.__globals__, get_network=mock.Mock(side_effect=[True, False, True])):
                        for now in range(0, 27, 3):
                            report = {}
                            with mock.patch.object(client["time"], "monotonic", return_value=now):
                                next_check = update(report, family, next_check)
                            if report:
                                observed[now] = report
                    key = "online" + str(family)
                    self.assertEqual(observed, {0: {key: True}, 12: {key: False}, 24: {key: True}})

    def test_psutil_disk_io_survives_missing_counters_without_reading_processes(self):
        class EndOfSamples(Exception):
            pass

        client = load_client("client-psutil.py")
        counter = namedtuple("Disk", "read_bytes write_bytes")
        process = mock.MagicMock()
        process.io_counters.return_value = counter(0, 0)
        process.cmdline.side_effect = getattr(client["psutil"], "AccessDenied", PermissionError)()
        samples = [{"sda": counter(100, 200)}, {"sda": counter(115, 240)}, PermissionError(), None,
                   {"sda": counter(300, 400)}, {"sda": counter(330, 5)}, {"sda": counter(331, 15)}]
        observed = []

        def after_sample(_interval):
            observed.append((client["diskIO"]["read"], client["diskIO"]["write"]))
            if len(observed) == len(samples):
                raise EndOfSamples

        with mock.patch.object(sys, "platform", "linux"), \
                mock.patch.dict(client["_disk_io"].__globals__, linux_disk_devices=lambda: {"sda"}), \
                mock.patch.object(client["psutil"], "Error", RuntimeError, create=True), \
                mock.patch.object(client["psutil"], "process_iter", return_value=[process], create=True) as processes, \
                mock.patch.object(client["psutil"], "disk_io_counters", side_effect=samples, create=True), \
                mock.patch.object(client["time"], "sleep", side_effect=after_sample), \
                self.assertRaises(EndOfSamples):
            client["_disk_io"]()
        processes.assert_not_called()
        self.assertEqual(observed, [(0, 0), (15, 40), (0, 0), (0, 0), (0, 0), (30, 0), (1, 10)])

    def test_os_detection_prefers_host_release_and_falls_back_to_local_release(self):
        host_path = '/run/host/os-release'
        local_path = '/etc/os-release'
        local_release = 'NAME="Alpine Linux"\nID=alpine\n'
        cases = (
            ({host_path: 'ID="debian"\n', local_path: local_release}, 'debian'),
            ({local_path: local_release}, 'alpine'),
            ({host_path: 'NAME=Debian\n', local_path: local_release}, 'alpine'),
            ({}, 'linux'),
        )
        for filename in ("client-linux.py", "client-psutil.py"):
            client = load_client(filename)
            for files, expected in cases:
                with self.subTest(client=filename, files=files):
                    def open_release(path, **kwargs):
                        if path not in files:
                            raise FileNotFoundError(path)
                        return mock.mock_open(read_data=files[path])()

                    with mock.patch.object(client["platform"], "system", return_value="Linux"), \
                            mock.patch("builtins.open", side_effect=open_release):
                        self.assertEqual(client["get_os_name"](), expected)

    def test_os_detection_has_platform_fallbacks(self):
        psutil_client = load_client("client-psutil.py")
        with mock.patch.object(psutil_client["platform"], "system", return_value="Windows Server 2022"):
            self.assertEqual(psutil_client["get_os_name"](), "windows")

        linux_client = load_client("client-linux.py")
        with mock.patch.object(linux_client["platform"], "system", return_value="FreeBSD"):
            self.assertEqual(linux_client["get_os_name"](), "freebsd")

    def test_cpu_model_prefers_specific_model_and_has_vendor_fallback(self):
        linux_client = load_client("client-linux.py")
        linux_globals = linux_client["get_cpu_model"].__globals__
        with mock.patch.dict(linux_globals, {
            "get_cpuinfo_values": lambda: {"model name": "AMD EPYC 7B13"},
            "get_lscpu_info": lambda: {"vendor id": "AuthenticAMD", "architecture": "x86_64"},
        }):
            self.assertEqual(linux_client["get_cpu_model"](), "AMD EPYC 7B13")

        psutil_client = load_client("client-psutil.py")
        platform_module = psutil_client["platform"]
        uname = types.SimpleNamespace(processor="", machine="x86_64")
        with mock.patch.object(platform_module, "processor", return_value=""), \
                mock.patch.object(platform_module, "uname", return_value=uname), \
                mock.patch.object(platform_module, "machine", return_value="x86_64"), \
                mock.patch.object(platform_module, "platform", return_value="Linux GenuineIntel"):
            self.assertEqual(psutil_client["get_cpu_model"](), "GenuineIntel")


if __name__ == "__main__":
    unittest.main()
