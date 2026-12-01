import io
import os
import runpy
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock


CLIENT_DIR = Path(__file__).resolve().parent
MIB = 1024 * 1024


class ClientCpuAndFilesystemTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.linux = runpy.run_path(str(CLIENT_DIR / "client-linux.py"))
        psutil = mock.Mock(Error=RuntimeError)
        with mock.patch.dict(sys.modules, psutil=psutil):
            cls.portable = runpy.run_path(str(CLIENT_DIR / "client-psutil.py"))

    def test_linux_cpu_uses_non_guest_deltas_and_treats_iowait_as_idle(self):
        samples = (
            ("0 0 0 10 0 0 90 0 0 0", 90.0),
            ("10 0 0 1 89 0 0 0 0 0", 10.0),
            ("20 10 0 30 0 10 20 10 15 5", 70.0),
            ("0 0 0 0 0 0 0 0 0 0", 0.0),
            ("10 0 5 5", 75.0),
        )
        for fields, expected in samples:
            with self.subTest(fields=fields):
                initial = io.StringIO("cpu  " + " ".join("0" for _ in fields.split()) + "\n")
                final = io.StringIO("cpu  " + fields + "\n")
                with mock.patch("builtins.open", side_effect=(initial, final)), mock.patch.object(self.linux["time"], "sleep"):
                    self.assertEqual(self.linux["get_cpu"](), expected)

    def test_linux_mount_escapes_and_failed_mounts_do_not_hide_other_disks(self):
        mounts = (
            "/dev/a / ext4 rw 0 0\n"
            "/dev/b /removed xfs rw 0 0\n"
            "/dev/b /space\\040and\\011tab xfs rw 0 0\n"
            "/dev/b /duplicate xfs rw 0 0\n"
            "/dev/c /literal\\134040 ext4 rw 0 0\n"
        )
        # 5 blocks are reserved but unwritten.
        stat = SimpleNamespace(f_blocks=100, f_bfree=85, f_bavail=80, f_frsize=MIB)

        def statvfs(path):
            if path == "/removed":
                raise FileNotFoundError(path)
            return stat

        with mock.patch("builtins.open", return_value=io.StringIO(mounts)), mock.patch.object(os.path, "samefile", return_value=True), \
                mock.patch.object(self.linux["os"], "statvfs", side_effect=statvfs) as collect:
            self.assertEqual(self.linux["get_hdd"](), (300, 45))
        self.assertEqual(collect.call_args_list, [
            mock.call("/"), mock.call("/removed"), mock.call("/space and\ttab"), mock.call("/literal\\040"),
        ])

    def test_psutil_counts_each_readable_device_once_after_mount_errors(self):
        psutil = self.portable["psutil"]
        mounts = [("a", "/"), ("b", "/restricted"), ("b", "/accessible"), ("b", "/duplicate"), ("c", "/lost"), ("d", "/data")]
        partitions = [SimpleNamespace(device=device, mountpoint=path, fstype="ext4") for device, path in mounts]

        def disk_usage(path):
            if path == "/restricted":
                raise PermissionError(path)
            if path == "/lost":
                raise FileNotFoundError(path)
            return SimpleNamespace(total=100 * MIB, used=15 * MIB)

        with mock.patch.object(sys, "platform", "linux"), mock.patch.object(os.path, "samefile", return_value=True), \
                mock.patch.object(psutil, "disk_partitions", return_value=partitions), \
                mock.patch.object(psutil, "disk_usage", side_effect=disk_usage) as collect:
            self.assertEqual(self.portable["get_hdd"](), (300, 45))
        self.assertEqual(collect.call_args_list, [
            mock.call("/"), mock.call("/restricted"), mock.call("/accessible"), mock.call("/lost"), mock.call("/data"),
        ])

    def test_both_clients_count_f2fs_vfat_and_ntfs3(self):
        psutil = self.portable["psutil"]
        for fstype in ("f2fs", "vfat", "ntfs3"):
            with self.subTest(fstype=fstype):
                mount = SimpleNamespace(device="/dev/test", mountpoint="/data", fstype=fstype)
                usage = SimpleNamespace(total=100 * MIB, used=15 * MIB)
                stat = SimpleNamespace(f_blocks=100, f_bfree=85, f_bavail=80, f_frsize=MIB)
                mounts = io.StringIO("/dev/test /data {} rw 0 0\n".format(fstype))
                with mock.patch("builtins.open", return_value=mounts), mock.patch.object(os.path, "samefile", return_value=True), \
                        mock.patch.object(self.linux["os"], "statvfs", return_value=stat):
                    self.assertEqual(self.linux["get_hdd"](), (100, 15))
                with mock.patch.object(sys, "platform", "linux"), mock.patch.object(os.path, "samefile", return_value=True), \
                        mock.patch.object(psutil, "disk_partitions", return_value=[mount]), \
                        mock.patch.object(psutil, "disk_usage", return_value=usage):
                    self.assertEqual(self.portable["get_hdd"](), (100, 15))

    def test_diskstats_reads_whole_disk_sectors_once(self):
        stats = (
            "259 0 nvme0n1 1 0 30 1 2 0 40 1 0 0 0\n"
            "259 1 nvme0n1p1 1 0 20 1 2 0 10 1 0 0 0\n"
        )
        with mock.patch.object(self.linux["os"], "listdir", side_effect=lambda path: ["nvme0n1"] if path == "/sys/block" else []), \
                mock.patch("builtins.open", return_value=io.StringIO(stats)):
            self.assertEqual(self.linux["get_disk_io_counters"](), {("259", "0", "nvme0n1"): (30 * 512, 40 * 512)})

    def test_disk_changes_and_collection_failure_start_new_baselines(self):
        samples = [
            {"a": (200, 100)}, {"a": (300, 150), "b": (9000, 8000)},
            {"a": (20, 160), "b": (9010, 8020)}, {"b": (9020, 8025)},
            FileNotFoundError(), {"b": (9999, 9999)},
        ]
        expected = [(0, 0), (100, 50), (10, 30), (10, 5), (0, 0), (0, 0)]
        observed = []

        def sample_complete(_):
            io_stats = self.linux["diskIO"]
            observed.append((io_stats["read"], io_stats["write"]))
            if len(observed) == len(expected):
                raise StopIteration

        worker = self.linux["_disk_io"]
        with mock.patch.dict(worker.__globals__, get_disk_io_counters=mock.Mock(side_effect=samples)), \
                mock.patch.object(self.linux["time"], "sleep", side_effect=sample_complete), self.assertRaises(StopIteration):
            worker()
        self.assertEqual(observed, expected)

    def test_linux_memory_includes_tmpfs_and_uses_available_if_present(self):
        meminfo = ("MemTotal: 1000 kB\nMemFree: 200 kB\nCached: 500 kB\nShmem: 400 kB\n"
                   "Buffers: 20 kB\nSReclaimable: 30 kB\nSwapTotal: 20 kB\nSwapFree: 15 kB\n")
        for extra, used in [("", 650), ("MemAvailable: 300 kB\n", 700)]:
            with mock.patch("builtins.open", return_value=io.StringIO(meminfo + extra)):
                self.assertEqual(self.linux["get_memory"](), (1000, used, 20, 15))
        ram = SimpleNamespace(total=1000 * 1024, used=350 * 1024, available=300 * 1024)
        with mock.patch.object(self.portable["psutil"], "virtual_memory", return_value=ram), mock.patch.object(sys, "platform", "linux"):
            self.assertEqual(self.portable["get_memory"](), (1000, 700))

    def test_block_devices_exclude_loop_and_stacked_devices(self):
        def entries(path):
            if path == '/sys/block':
                return ['sda', 'nvme0n1', 'loop1', 'dm-0', 'md1']
            return {'dm-0': ['sda1'], 'md1': ['dm-0', 'nvme0n1p1']}.get(path.split('/')[3], [])
        for client in (self.linux, self.portable):
            with mock.patch.object(os, "listdir", side_effect=entries):
                self.assertEqual(client["linux_disk_devices"](), {"sda", "nvme0n1"})

    @unittest.skipUnless(hasattr(os, "makedev"), "Unix device IDs required")
    def test_host_disk_aliases_recover_inaccessible_filesystems_and_warn_once(self):
        host = ('10 1 8:1 / / rw - ext4 /dev/sda1 rw\n'
                '11 1 8:2 / /data rw - xfs /dev/sda2 rw\n')
        local = '20 1 8:1 /hostname /etc/hostname ro - ext4 /dev/sda1 ro\n'
        marker = '21 1 8:2 /marker /run/host/disks/data ro - xfs /dev/sda2 ro\n'
        left, right = os.makedev(8, 1), os.makedev(8, 2)
        devices = {'/proc/1/root/': left, '/proc/1/root/data': right,
                   '/etc/hostname': left, '/run/host/disks/data': right}
        def usage(path):
            blocks = 100 if devices[path] == left else 200
            return SimpleNamespace(f_blocks=blocks, f_bfree=blocks // 2, f_frsize=MIB)
        for client in (self.linux, self.portable):
            for accessible, alias, expected in [(True, '', (300, 150)), (False, '', (100, 50)), (False, marker, (300, 150))]:
                def table(path, **kwargs):
                    return io.StringIO(host if path == '/proc/1/mountinfo' else local + alias)
                stderr = io.StringIO()
                with mock.patch.object(sys, "platform", "linux"), mock.patch.object(sys, "stderr", stderr), \
                        mock.patch("builtins.open", side_effect=table), mock.patch.object(os.path, "samefile", return_value=False), \
                        mock.patch.object(os, "access", return_value=accessible), mock.patch.object(os, "statvfs", side_effect=usage), \
                        mock.patch.object(os, "stat", side_effect=lambda path: SimpleNamespace(st_dev=devices[path])):
                    for _ in range(2):
                        self.assertEqual(client["host_disk_usage"]({"ext4", "xfs"}), expected)
                self.assertEqual(stderr.getvalue().count("Host disk metrics incomplete"), int(expected == (100, 50)))


if __name__ == "__main__":
    unittest.main()
