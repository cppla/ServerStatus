#!/usr/bin/env python3
# coding: utf-8
# Update by : https://github.com/cppla/ServerStatus, Update date: 20250902
# 版本：1.1.0, 支持Python版本：3.6+
# 支持操作系统： Linux, OSX, FreeBSD, OpenBSD and NetBSD, both 32-bit and 64-bit architectures
# 说明: 默认情况下修改server和user就可以了。丢包率监测方向可以自定义，例如：CU = "www.facebook.com"。

SERVER = ""
USER = ""


PASSWORD = "USER_DEFAULT_PASSWORD"
PORT = 35601
CU = "cu.tz.cloudcpp.com"
CT = "ct.tz.cloudcpp.com"
CM = "cm.tz.cloudcpp.com"
PROBEPORT = 80
PROBE_PROTOCOL_PREFER = "ipv4"  # ipv4, ipv6
PING_PACKET_HISTORY_LEN = 100
INTERVAL = 1

import socket
import time
import timeit
import re
import os
import sys
import json
import errno
import subprocess
import threading
import platform
from queue import Queue
from urllib.parse import urlsplit

def _env_str(name, default):
    value = os.getenv(name)
    if value is None or value == "":
        return default
    return value

def _env_int(name, default):
    value = os.getenv(name)
    if value is None or value == "":
        return default
    try:
        return int(value)
    except ValueError:
        return default

# Allow docker env overrides. 优先级：运行程序传递参数 > 用户修改的USER > Docker/系统
SERVER = _env_str("SERVER", SERVER) if SERVER == "" else SERVER
USER = _env_str("USER", USER) if USER == "" else USER
PASSWORD = _env_str("PASSWORD", PASSWORD)
PORT = _env_int("PORT", PORT)
INTERVAL = _env_int("INTERVAL", INTERVAL)
PROBEPORT = _env_int("PROBEPORT", PROBEPORT)
PROBE_PROTOCOL_PREFER = _env_str("PROBE_PROTOCOL_PREFER", PROBE_PROTOCOL_PREFER)
history_len = _env_int("PING_PACKET_HISTORY_LEN", PING_PACKET_HISTORY_LEN)
if history_len > 0:
    PING_PACKET_HISTORY_LEN = history_len
else:
    print("PING_PACKET_HISTORY_LEN must be positive; using {}".format(PING_PACKET_HISTORY_LEN),
          file=sys.stderr)
CU = _env_str("CU", CU)
CT = _env_str("CT", CT)
CM = _env_str("CM", CM)
traffic_scope = os.getenv("TRAFFIC_INTERFACES", "").strip()
TRAFFIC_INTERFACES = {name.strip() for name in traffic_scope.split(",")} if traffic_scope else set()
_last_traffic_warning = ""


def get_traffic_boot_id():
    if sys.platform.startswith('linux'):
        try:
            with open('/proc/sys/kernel/random/boot_id', encoding='ascii') as boot:
                return boot.read(37).strip()
        except (OSError, UnicodeError):
            pass
    return None


TRAFFIC_BOOT_ID = get_traffic_boot_id()

def parse_cli_args(arguments):
    overrides = {}
    for argument in arguments:
        key, separator, value = argument.partition('=')
        if separator and key in {'SERVER', 'PORT', 'USER', 'PASSWORD', 'INTERVAL'}:
            overrides[key] = value
    return overrides

def get_uptime():
    with open('/proc/uptime', 'r') as f:
        uptime = f.readline().split('.', 2)
        return int(uptime[0])

def get_memory():
    re_parser = re.compile(r'^(?P<key>\S*):\s*(?P<value>\d*)\s*kB')
    result = dict()
    for line in open('/proc/meminfo'):
        match = re_parser.match(line)
        if not match:
            continue
        key, value = match.groups()
        result[key] = int(value)
    total = result['MemTotal']
    available = result.get('MemAvailable')
    if available is None:
        cache = result['Cached'] + result.get('SReclaimable', 0) - result.get('Shmem', 0)
        available = result['MemFree'] + result['Buffers'] + max(0, cache)
    used = total - min(total, max(0, available))
    return total, used, result['SwapTotal'], result['SwapFree']

_missing_host_disks = set()


def warn_missing_disks(missing):
    global _missing_host_disks
    if missing and missing != _missing_host_disks:
        print("Host disk metrics incomplete: " + ", ".join(sorted(missing)) +
              ". Bind a read-only file from each missing filesystem and check /proc/1/mountinfo.",
              file=sys.stderr, flush=True)
    _missing_host_disks = missing


def disk_mounts(pid, valid_fs):
    mounts = []
    with open('/proc/{}/mountinfo'.format(pid), encoding=sys.getfilesystemencoding(), errors='surrogateescape') as table:
        for line in table:
            before, _, after = line.partition(' - ')
            fields, filesystem = before.split(' '), after.split(' ')
            if len(fields) < 5 or len(filesystem) < 2 or filesystem[0] not in valid_fs:
                continue
            device = os.makedev(*map(int, fields[2].split(':')))
            path = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), fields[4])
            mounts.append((device, filesystem[1], path))
    return mounts


def host_disk_usage(valid_fs):
    if not sys.platform.startswith('linux'):
        return None
    try:
        if os.path.samefile('/proc/self/ns/mnt', '/proc/1/ns/mnt'):
            return None
    except OSError:
        pass  # Docker can deny namespace symlinks but still expose mountinfo.
    try:
        host = disk_mounts('1', valid_fs)
        local = disk_mounts('self', valid_fs)
    except OSError:
        warn_missing_disks({'unreadable PID 1 or client mount table'})
        return None

    aliases = {}
    for device, _, path in local:
        aliases.setdefault(device, []).append(path)
    host_root_accessible = os.access('/proc/1/root', os.X_OK)
    counted_devices, counted_sources = set(), set()
    size = used = 0
    for device, source, path in host:
        if device in counted_devices or source in counted_sources:
            continue
        paths = aliases.get(device, [])
        if host_root_accessible:
            paths = ['/proc/1/root' + path] + paths
        for candidate in paths:
            try:
                if os.stat(candidate).st_dev != device:
                    continue
                st = os.statvfs(candidate)
            except OSError:
                continue
            counted_sources.add(source)
            counted_devices.add(device)
            size += st.f_blocks * st.f_frsize
            used += (st.f_blocks - st.f_bfree) * st.f_frsize
            break
    missing = {'{} ({}:{})'.format(path, os.major(device), os.minor(device))
               for device, source, path in host if device not in counted_devices and source not in counted_sources}
    warn_missing_disks(missing)
    return size // (1024 * 1024), used // (1024 * 1024)


def get_hdd():
    valid_fs = {
        "ext4", "ext3", "ext2", "reiserfs", "jfs", "btrfs", "fuseblk",
        "zfs", "simfs", "ntfs", "ntfs3", "fat32", "vfat", "exfat", "xfs", "f2fs"
    }
    host = host_disk_usage(valid_fs)
    if host is not None:
        return host
    counted = set()
    size = 0
    used = 0
    try:
        with open("/proc/mounts", encoding=sys.getfilesystemencoding(), errors="surrogateescape") as f:
            for line in f:
                parts = re.split(r'[ \t]+', line, maxsplit=3)
                if len(parts) < 3:
                    continue
                device = parts[0]
                fstype = parts[2].lower()
                if fstype not in valid_fs or device in counted:
                    continue
                # procfs represents whitespace and backslashes with octal escapes.
                mountpoint = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), parts[1])
                try:
                    st = os.statvfs(mountpoint)
                except OSError:
                    continue
                counted.add(device)
                size += st.f_blocks * st.f_frsize
                used += (st.f_blocks - st.f_bfree) * st.f_frsize
    except OSError:
        pass
    return size // (1024 * 1024), used // (1024 * 1024)

def get_time():
    with open("/proc/stat", "r") as f:
        # user, nice, system, idle, iowait, irq, softirq, steal.
        # Later guest counters are already included in user and nice.
        return [int(value) for value in f.readline().split()[1:9]]

def get_cpu(wait=None):
    previous = get_time()
    if wait is None:
        time.sleep(INTERVAL)
    else:
        wait(INTERVAL)
    current = get_time()
    deltas = [max(0, end - start) for start, end in zip(previous, current)]
    total = sum(deltas)
    if not total:
        return 0.0
    idle = sum(deltas[3:5])
    return round(100.0 * (total - idle) / total, 1)

def get_cpu_cores():
    try:
        with open('/proc/stat') as f:
            cores = sum(1 for line in f if re.match(r'^cpu\d+\s', line))
        if cores > 0:
            return cores
    except Exception:
        pass
    return os.cpu_count() or 0

def normalize_cpu_model(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()[:160]

def is_generic_cpu_model(value):
    v = value.lower().replace('-', '').replace('_', '').replace(' ', '')
    return v in ('', 'unknown', 'x8664', 'amd64', 'i386', 'i686', 'aarch64', 'arm64') or v.startswith('armv')

def collect_cpu_fields(lines, result):
    for line in lines:
        key, separator, value = line.partition(':')
        key = key.strip().lower()
        if separator and key not in result:
            value = normalize_cpu_model(value)
            if value:
                result[key] = value

def get_lscpu_info():
    result = {}
    try:
        output = subprocess.check_output(['lscpu'], stderr=subprocess.DEVNULL, timeout=2).decode(errors='ignore')
        collect_cpu_fields(output.splitlines(), result)
    except Exception:
        pass
    return result

def get_cpuinfo_values():
    result = {}
    try:
        with open('/proc/cpuinfo') as f:
            collect_cpu_fields(f, result)
    except Exception:
        pass
    return result

def get_cpu_model():
    cpuinfo = get_cpuinfo_values()
    lscpu = get_lscpu_info()
    for value in (
        cpuinfo.get('model name'),
        lscpu.get('model name'),
        cpuinfo.get('hardware'),
        cpuinfo.get('processor'),
        platform.processor(),
    ):
        value = normalize_cpu_model(value)
        if value and not value.isdigit() and not is_generic_cpu_model(value):
            return value
    vendor = normalize_cpu_model(lscpu.get('vendor id') or cpuinfo.get('vendor_id'))
    if vendor:
        return vendor
    return normalize_cpu_model(lscpu.get('architecture') or platform.machine() or platform.processor())

def get_os_name():
    try:
        sysname = platform.system().lower()
        if sysname.startswith('linux'):
            for path in ('/run/host/os-release', '/etc/os-release'):
                try:
                    with open(path, encoding='utf-8') as f:
                        for line in f:
                            if line.startswith('ID='):
                                value = line[3:].strip().strip('"\'')
                                if value:
                                    return value
                                break
                except (OSError, UnicodeError):
                    continue
            return 'linux'
        if sysname.startswith('darwin'):
            return 'darwin'
        if sysname.startswith('freebsd'):
            return 'freebsd'
        if sysname.startswith('openbsd'):
            return 'openbsd'
        if sysname.startswith('netbsd'):
            return 'netbsd'
        return sysname or 'unknown'
    except Exception:
        return 'unknown'

def is_ignored_network_interface(name):
    name = str(name or '').strip().lower()
    is_loopback = (
        name == 'lo'
        or (name.startswith('lo') and name[2:].isdigit())
        or name.startswith('loopback')
    )
    virtual_prefixes = ('tun', 'docker', 'veth', 'br-', 'vmbr', 'vnet', 'kube')
    return not name or is_loopback or name.startswith(virtual_prefixes)

def linux_vlan_parents(names):
    parents = {}
    try:
        with open('/proc/net/vlan/config') as config:
            for line in config:
                fields = line.split('|')
                if len(fields) == 3 and fields[1].strip().isdigit():
                    parents[fields[0].strip()] = fields[2].strip()
        return parents
    except OSError:
        pass

    # Some kernels expose VLAN devices only through sysfs.
    for name in names:
        path = '/sys/class/net/' + name
        try:
            with open(path + '/uevent') as uevent:
                if 'DEVTYPE=vlan' not in uevent.read().splitlines():
                    continue
            for entry in os.listdir(path):
                if entry.startswith('lower_'):
                    parents[name] = entry[len('lower_'):]
                    break
        except OSError:
            continue
    return parents


def linux_bond_members(names):
    members = set()
    try:
        masters = os.listdir('/proc/net/bonding')
    except OSError:
        if not os.path.isfile('/sys/class/net/bonding_masters'):
            return members
        try:
            with open('/sys/class/net/bonding_masters') as source:
                masters = source.read().split()
        except OSError:
            return members
    for master in names.intersection(masters):
        try:
            with open('/sys/class/net/{}/bonding/slaves'.format(master)) as source:
                members.update(source.read().split())
        except OSError:
            try:
                with open('/proc/net/bonding/' + master) as source:
                    members.update(line.partition(':')[2].strip() for line in source if line.startswith('Slave Interface:'))
            except OSError:
                continue
    return members


def counted_interfaces(counters, bridge_ports=None):
    if TRAFFIC_INTERFACES:
        return TRAFFIC_INTERFACES.intersection(counters)
    included = {name for name in counters if not is_ignored_network_interface(name)}
    if not sys.platform.startswith('linux'):
        return included
    parents = linux_vlan_parents(counters)
    lower = {name: [parent] for name, parent in parents.items()}
    for name in included.union(parents.values()):
        try:
            lower[name] = os.listdir('/sys/class/net/{}/brif'.format(name))
        except OSError:
            continue

    def fully_covered(name, ancestors):
        devices = lower.get(name)
        if not devices:
            return False
        # A bridge can send through any port, including a filtered veth used
        # as a gateway. Dropping it on a partial match would hide that traffic.
        path = ancestors | {name}
        return all(port not in path and (port in included or fully_covered(port, path))
                   for port in devices)

    counted = {name for name in included if not fully_covered(name, set())}
    counted -= linux_bond_members(counted)
    if bridge_ports is not None:
        # Entries in lower other than VLANs came from a successful brif read.
        for name in included.intersection(lower).difference(parents):
            if name in counted and lower[name]:
                # A partially covered bridge stays billable. Check its entire
                # lower path for overlap, including deduplicated VLANs.
                reachable = set()
                pending = list(lower[name])
                while pending:
                    port = pending.pop()
                    if port != name and port not in reachable:
                        reachable.add(port)
                        pending.extend(lower.get(port, ()))
                bridge_ports[name] = reachable
            elif lower[name]:
                # Standby accounting relies on direct port readings only.
                bridge_ports[name] = lower[name]
    return counted


def network_counters(bridges=None, excluded=None):
    counters = {}
    try:
        with open('/proc/net/dev') as devices:
            for line in devices:
                name, separator, data = line.rpartition(':')
                if separator:
                    fields = data.split()
                    counters[name.strip()] = int(fields[0]), int(fields[8])
    except OSError:
        return {}
    bridge_ports = {} if bridges is not None else None
    selected = counted_interfaces(counters, bridge_ports)
    if excluded is not None and not TRAFFIC_INTERFACES:
        excluded.update(counters.keys() - selected)
    if bridge_ports:
        for name, ports in bridge_ports.items():
            bridges[name] = (counters[name], ports)
    return {name: counters[name] for name in selected}


def liuliang(counters=None):
    global _last_traffic_warning
    if counters is None:
        counters = network_counters()
    missing = TRAFFIC_INTERFACES.difference(counters)
    warning = ""
    if missing:
        warning = "Missing TRAFFIC_INTERFACES: " + ", ".join(repr(name) for name in sorted(missing))
    elif not counters:
        warning = "No eligible traffic interface. Check TRAFFIC_INTERFACES and network visibility."
    if warning and warning != _last_traffic_warning:
        print(warning, file=sys.stderr, flush=True)
    _last_traffic_warning = warning
    if warning:
        return None
    return sum(rx for rx, _ in counters.values()), sum(tx for _, tx in counters.values())


def interface_key(name):
    try:
        return socket.if_nametoindex(name)
    except (AttributeError, OSError, ValueError):
        # Some platforms expose display names that have no socket index.
        return name


def linux_interface_indexes():
    if sys.platform.startswith('linux'):
        try:
            return {name: index for index, name in socket.if_nameindex()}
        except (AttributeError, OSError, ValueError):
            pass
    return None


def add_traffic_exclusions(report, before, after, excluded, previous):
    if not TRAFFIC_BOOT_ID or TRAFFIC_INTERFACES or before is None or after is None:
        return
    # Distinguish a deliberate exclusion from a missing counter read. Send
    # all exclusions on connection and only newly excluded devices thereafter.
    hidden = {'i' + str(before[name]) for name in excluded
              if name in before and before[name] == after.get(name)}
    removed = hidden if previous is None else hidden - previous
    if removed:
        report['traffic_boot_id'] = TRAFFIC_BOOT_ID
        report['traffic_excluded'] = sorted(removed)
    if previous is not None:
        previous.clear()
        previous.update(hidden)


def add_network_traffic(report, previous_excluded=None):
    before = linux_interface_indexes()
    bridges = {}
    excluded = set()
    counters = network_counters(bridges, excluded)
    totals = liuliang(counters)
    if totals is None:
        report['traffic_unavailable'] = True
        if excluded:
            add_traffic_exclusions(report, before, linux_interface_indexes(), excluded, previous_excluded)
        return
    if TRAFFIC_INTERFACES:
        report['traffic_explicit'] = True
    report['network_in'], report['network_out'] = totals
    report['network_rx'] = netSpeed['netrx']
    report['network_tx'] = netSpeed['nettx']
    if TRAFFIC_BOOT_ID:
        report['traffic_boot_id'] = TRAFFIC_BOOT_ID

    standby = {}
    for name, (pair, ports) in bridges.items():
        if name in counters:
            if not counters.keys().isdisjoint(ports):
                report['traffic_overlap'] = True
        elif all(port in counters for port in ports):
            # Only direct, selected ports can explain the bridge's overlap.
            standby[name] = (pair, ports)

    ids = {}
    for name in list(counters) + list(standby):
        ident = interface_key(name) if sys.platform.startswith('linux') else name
        if not isinstance(ident, int) and before and name in before:
            ident = before[name]
        ids[name] = 'i' + str(ident) if isinstance(ident, int) else 'n' + ident
    after = linux_interface_indexes()
    if len(set(ids.values())) != len(ids) or (before is not None and after is not None and
                                              any(before.get(name) != after.get(name) for name in ids)):
        # Retry on the next report instead of moving a baseline to another
        # device when a rename races the counter read.
        report['traffic_unavailable'] = True
        return
    report['traffic_counters'] = {ids[name]: pair for name, pair in counters.items()}
    if TRAFFIC_BOOT_ID and sys.platform.startswith('linux'):
        if all(ids[name].startswith('i') for name in counters):
            report['traffic_raw'] = True
            add_traffic_exclusions(report, before, after, excluded, previous_excluded)
        elif before is not None and after is not None:
            # Do not silently change a Linux ifindex into a display-name
            # meter just because the device disappeared during this read.
            report['traffic_unavailable'] = True
    if standby:
        report['traffic_standby'] = {
            ids[name]: {'bytes': pair, 'ports': sorted(ids[port] for port in ports)}
            for name, (pair, ports) in standby.items()
        }


def capture_traffic_checkpoint():
    if not TRAFFIC_BOOT_ID or not sys.platform.startswith('linux'):
        return None
    report = {}
    add_network_traffic(report)
    if report.get('traffic_raw'):
        return {'boot_id': report['traffic_boot_id'], 'uptime': get_uptime(),
                'explicit': bool(TRAFFIC_INTERFACES), 'counters': report['traffic_counters']}
    return None


def initial_traffic_checkpoint():
    try:
        current = capture_traffic_checkpoint()
    except (OSError, ValueError, IndexError):
        # The regular reporting loop can retry a transient startup read.
        return None
    supplied = os.getenv('TRAFFIC_CHECKPOINT', '').strip()
    if not supplied or not current:
        return current
    try:
        sample = json.loads(supplied)
        if (isinstance(sample, dict) and sample.keys() == current.keys() and
                sample['boot_id'] == current['boot_id'] and sample['explicit'] is current['explicit'] and
                type(sample['uptime']) is int and 0 < sample['uptime'] <= current['uptime'] and
                isinstance(sample['counters'], dict) and sample['counters'].keys() == current['counters'].keys()):
            for device, pair in sample['counters'].items():
                if not (isinstance(pair, list) and len(pair) == 2 and
                        all(type(v) is int and 0 <= v <= limit for v, limit in zip(pair, current['counters'][device]))):
                    break
            else:
                return sample
    except (ValueError, RecursionError):
        pass
    print('Ignoring incompatible TRAFFIC_CHECKPOINT; using current counters.', file=sys.stderr, flush=True)
    return current


def tupd():
    try:
        output = subprocess.check_output(['ss', '-Hntu'], stderr=subprocess.DEVNULL)
        protocols = [line.split(None, 1)[0] for line in output.splitlines() if line.strip()]
    except (OSError, subprocess.CalledProcessError):
        protocols = []
    pids = [pid for pid in os.listdir('/proc') if pid.isdigit()]
    threads = 0
    for pid in pids:
        try:
            threads += len(os.listdir('/proc/{}/task'.format(pid)))
        except OSError:
            continue
    return protocols.count(b'tcp'), protocols.count(b'udp'), len(pids), threads


def get_network(ip_version):
    family = socket.AF_INET6 if ip_version == 6 else socket.AF_INET
    try:
        targets = socket.getaddrinfo('ipv{}.google.com'.format(ip_version), 80, family, socket.SOCK_STREAM)
    except OSError:
        return False
    for _, socktype, proto, _, address in targets:
        try:
            with socket.socket(family, socktype, proto) as probe:
                if family == socket.AF_INET6:
                    probe.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                probe.settimeout(2)
                probe.connect(address)
                return True
        except OSError:
            continue
    return False

def update_network_status(report, ip_version, next_check):
    now = time.monotonic()
    if now >= next_check:
        report['online' + str(ip_version)] = get_network(ip_version)
        return now + 10
    return next_check

lostRate = dict.fromkeys(('10010', '189', '10086'))
pingTime = dict.fromkeys(lostRate, -1)
netSpeed = {'netrx': 0, 'nettx': 0, 'clock': None, 'counters': {}}
diskIO = {
    'read': 0,
    'write': 0
}
monitorServer = {}

def update_net_speed(counters, now_clock=None):
    if now_clock is None:
        now_clock = time.monotonic()
    previous = netSpeed['counters']
    previous_clock = netSpeed['clock']
    rx = tx = 0
    if previous_clock is not None and now_clock > previous_clock:
        elapsed = now_clock - previous_clock
        for key in counters.keys() & previous.keys():
            current_rx, current_tx = counters[key]
            old_rx, old_tx = previous[key]
            rx += max(0, current_rx - old_rx)
            tx += max(0, current_tx - old_tx)
        rx, tx = int(rx / elapsed), int(tx / elapsed)
    netSpeed.update(counters=counters, clock=now_clock, netrx=rx, nettx=tx)
    return rx, tx

def add_probe_metrics(report):
    for mark, loss in lostRate.items():
        # Leave the optional loss field absent until this probe has warmed up.
        if loss is not None:
            report['ping_' + mark] = loss * 100
        report['time_' + mark] = pingTime[mark]


def _ping_thread(host, mark, port):
    lostPacket = 0
    packet_queue = Queue(maxsize=PING_PACKET_HISTORY_LEN)

    while True:
        # flush dns , every time.
        IP = host
        if host.count(':') < 1:  # if not plain ipv6 address, means ipv4 address or hostname
            try:
                if PROBE_PROTOCOL_PREFER == 'ipv4':
                    IP = socket.getaddrinfo(host, None, socket.AF_INET)[0][4][0]
                else:
                    IP = socket.getaddrinfo(host, None, socket.AF_INET6)[0][4][0]
            except Exception:
                pass

        if packet_queue.full():
            if packet_queue.get() == 0:
                lostPacket -= 1
        try:
            b = timeit.default_timer()
            socket.create_connection((IP, port), timeout=1).close()
            pingTime[mark] = int((timeit.default_timer() - b) * 1000)
            packet_queue.put(1)
        except socket.error as error:
            if error.errno == errno.ECONNREFUSED:
                pingTime[mark] = int((timeit.default_timer() - b) * 1000)
                packet_queue.put(1)
            else:
                pingTime[mark] = -1
                lostPacket += 1
                packet_queue.put(0)

        if packet_queue.full() or packet_queue.qsize() > 30:
            lostRate[mark] = float(lostPacket) / packet_queue.qsize()

        time.sleep(INTERVAL)

def _net_speed():
    while True:
        samples = {}
        for name, counters in network_counters().items():
            samples[interface_key(name)] = counters
        update_net_speed(samples)
        time.sleep(INTERVAL)


def linux_disk_devices():
    # Count the underlying devices: loop writes also hit their backing filesystem,
    # and device-mapper/RAID writes also appear in the slave device counters.
    devices = set()
    for name in os.listdir('/sys/block'):
        if name.startswith('loop') and name[4:].isdigit():
            continue
        try:
            if os.listdir('/sys/block/{}/slaves'.format(name)):
                continue
        except OSError:
            continue  # A missing or inaccessible device must not hide the others.
        devices.add(name)
    return devices


def get_disk_io_counters():
    devices = linux_disk_devices()
    counters = {}
    with open('/proc/diskstats') as f:
        for line in f:
            fields = line.split()
            if len(fields) < 14 or fields[2] not in devices:
                continue
            device = tuple(fields[:3])  # major, minor, kernel name
            # Linux reports sector counts in 512-byte units.
            counters[device] = (int(fields[5]) * 512, int(fields[9]) * 512)
    return counters


def _disk_io():
    previous = {}
    while True:
        try:
            current = get_disk_io_counters()
        except OSError:
            current = {}
        read = 0
        write = 0
        for device in current.keys() & previous.keys():
            old_read, old_write = previous[device]
            new_read, new_write = current[device]
            read += max(0, new_read - old_read)
            write += max(0, new_write - old_write)
        diskIO.update(read=read, write=write)
        previous = current
        time.sleep(INTERVAL)


def get_realtime_data():
    for host, mark in ((CU, '10010'), (CT, '189'), (CM, '10086')):
        threading.Thread(target=_ping_thread, args=(host, mark, PROBEPORT), daemon=True).start()
    for target in (_net_speed, _disk_io):
        threading.Thread(target=target, daemon=True).start()


def monitor_target(kind, target):
    if kind == 'tcp':
        if target[:6].lower() == 'tcp://':
            target = target[6:].rstrip('/')
        host, port = target.rsplit(':', 1)
        if host.startswith('[') and host.endswith(']'):
            host = host[1:-1]
        port = int(port)
    elif kind in ('http', 'https'):
        url = urlsplit(target if '://' in target else '//' + target)
        host = url.hostname
        port = url.port
        if port is None:
            port = 443 if kind == 'https' else 80
    else:
        raise ValueError('Unknown monitor type')
    if not host or not 0 < port <= 65535:
        raise ValueError('Invalid monitor address')
    return host, port


def monitor_latency(state, stopped):
    host, port = monitor_target(state['type'], state['host'])
    preferred = socket.AF_INET if PROBE_PROTOCOL_PREFER == 'ipv4' else socket.AF_INET6
    targets = socket.getaddrinfo(host, port, socket.AF_UNSPEC, socket.SOCK_STREAM)
    for family, socktype, proto, _, address in sorted(targets, key=lambda target: target[0] != preferred):
        if stopped.is_set():
            break
        try:
            with socket.socket(family, socktype, proto) as probe:
                probe.settimeout(1)
                start = timeit.default_timer()
                probe.connect(address)
                return int((timeit.default_timer() - start) * 1000)
        except OSError:
            continue
    return None


def _monitor_thread(name, state, interval, stopped):
    while not stopped.is_set() and monitorServer.get(name) is state:
        try:
            state['latency'] = monitor_latency(state, stopped)
        except (OSError, ValueError):
            state['latency'] = None
        if stopped.wait(interval):
            break


def monitor_value(state):
    if 'latency' not in state:
        return 'pending'
    latency = state['latency']
    if latency is None:
        return 'failed'
    # Older clients sent a bare zero for both a fast success and a failure.
    return '0ms' if latency == 0 else str(latency)


# Keep both legacy idle deadlines (15s and 20s) while a report is sampled.
KEEPALIVE_INTERVAL = 5


class ReportStream:
    def __init__(self, connection):
        self.connection = connection
        self.lock = threading.Lock()
        self.stopped = threading.Event()
        self.last_report = time.monotonic()
        self.worker = threading.Thread(target=self._keepalive, daemon=True)
        self.worker.start()

    def _keepalive(self):
        # Both servers accept "pong off" without sending a reply.
        while not self.stopped.wait(KEEPALIVE_INTERVAL):
            with self.lock:
                idle = time.monotonic() - self.last_report
                if idle < KEEPALIVE_INTERVAL:
                    continue
                # A stalled sampler must eventually appear offline.
                if idle > INTERVAL + 20:
                    break
                try:
                    self.connection.sendall(b'pong off\n')
                except OSError:
                    break
        self.stopped.set()

    def wait_for_sample(self, seconds):
        if self.stopped.wait(seconds):
            raise ConnectionError("Report connection closed while sampling")

    def send_report(self, report):
        data = ("update " + json.dumps(report) + "\n").encode("utf-8")
        with self.lock:
            if self.stopped.is_set():
                raise ConnectionError("Report connection closed")
            self.connection.sendall(data)
            self.last_report = time.monotonic()

    def close(self):
        self.stopped.set()
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.worker.join()


def read_handshake_line(reader):
    line = reader.readline()
    if not line.endswith(b'\n'):
        raise ConnectionError("Server disconnected during the handshake")
    # Legacy C++ servers pad each line ending with NUL bytes.
    return line.strip(b'\x00\r\n').decode('utf-8')


def assign_monitor_display_names(monitors):
    # Older servers send the raw config names, including duplicates.
    suffixes = {monitor['name']: 0 for monitor in monitors}
    for monitor in monitors:
        name = monitor['name']
        suffix = suffixes[name] + 1
        while suffix > 1:
            candidate = f'{name} ({suffix})'
            if candidate not in suffixes:
                monitor['name'] = candidate
                suffixes[candidate] = 1
                break
            suffix += 1
        suffixes[name] = suffix


def agent_handshake(connection, username, password):
    with connection.makefile('rb') as reader:
        greeting = read_handshake_line(reader)
        if 'Authentication required' not in greeting:
            raise ConnectionError(greeting)
        connection.sendall((username + ':' + password + '\n').encode('utf-8'))
        status = read_handshake_line(reader)
        if 'Authentication successful' not in status:
            raise ConnectionError(status)
        family = read_handshake_line(reader)
        if family == 'You are connecting via: IPv4':
            check_ip = 6
        elif family == 'You are connecting via: IPv6':
            check_ip = 4
        else:
            raise ConnectionError("Unexpected address family: " + family)

        # Older Go and C++ servers acknowledge unknown commands with '1' in
        # pong mode. The reply follows every monitor line on the same stream.
        connection.sendall(b'pong on\nmonitors end\npong off\n')
        monitors = []
        while True:
            line = read_handshake_line(reader)
            if line in ('monitors end', '1'):
                assign_monitor_display_names(monitors)
                return check_ip, monitors
            monitors.append(json.loads(line))


if __name__ == '__main__':
    if sys.argv[1:] == ['--traffic-checkpoint']:
        checkpoint = capture_traffic_checkpoint()
        if not checkpoint:
            sys.exit('No complete Linux traffic checkpoint available')
        print(json.dumps(checkpoint, separators=(',', ':')))
        sys.exit(0)
    cli_args = parse_cli_args(sys.argv[1:])
    SERVER = cli_args.get('SERVER', SERVER)
    PORT = int(cli_args.get('PORT', PORT))
    USER = cli_args.get('USER', USER)
    PASSWORD = cli_args.get('PASSWORD', PASSWORD)
    INTERVAL = int(cli_args.get('INTERVAL', INTERVAL))
    if INTERVAL < 1:
        sys.exit("INTERVAL must be a positive number of seconds")
    socket.setdefaulttimeout(30)
    startup_checkpoint = initial_traffic_checkpoint()
    get_realtime_data()
    while True:
        s = None
        stream = None
        try:
            print("Connecting...")
            s = socket.create_connection((SERVER, PORT))
            check_ip, monitors = agent_handshake(s, USER, PASSWORD)
            stream = ReportStream(s)
            print("Authentication successful. Received {} monitors.".format(len(monitors)))
            for monitor in monitors:
                name = monitor['name']
                state = {
                    'type': monitor['type'],
                    'host': monitor['host'],
                }
                monitorServer[name] = state
                thread = threading.Thread(
                    target=_monitor_thread,
                    args=(name, state, monitor['interval'], stream.stopped),
                    daemon=True,
                )
                thread.start()

            next_ip_check = 0.0
            CPUCores = get_cpu_cores()
            CPUModel = get_cpu_model()
            pending_checkpoint = startup_checkpoint
            previous_excluded = set()
            while True:
                CPU = get_cpu(stream.wait_for_sample)
                Uptime = get_uptime()
                Load_1, Load_5, Load_15 = os.getloadavg()
                MemoryTotal, MemoryUsed, SwapTotal, SwapFree = get_memory()
                HDDTotal, HDDUsed = get_hdd()
                array = {}
                next_ip_check = update_network_status(array, check_ip, next_ip_check)

                array['uptime'] = Uptime
                array['load_1'] = Load_1
                array['load_5'] = Load_5
                array['load_15'] = Load_15
                array['memory_total'] = MemoryTotal
                array['memory_used'] = MemoryUsed
                array['swap_total'] = SwapTotal
                array['swap_used'] = SwapTotal - SwapFree
                array['hdd_total'] = HDDTotal
                array['hdd_used'] = HDDUsed
                if _missing_host_disks:
                    array['hdd_incomplete'] = True
                array['cpu'] = CPU
                array['cpu_cores'] = CPUCores
                array['cpu_model'] = CPUModel
                add_network_traffic(array, previous_excluded)
                if pending_checkpoint and array.get('traffic_raw'):
                    array['traffic_checkpoint'] = pending_checkpoint
                add_probe_metrics(array)
                array['tcp'], array['udp'], array['process'], array['thread'] = tupd()
                array['io_read'] = diskIO.get("read")
                array['io_write'] = diskIO.get("write")
                array['os'] = get_os_name()
                array['custom'] = ';'.join(
                    f"{name}={monitor_value(state)}" for name, state in sorted(monitorServer.items())
                )
                stream.send_report(array)
                if 'traffic_checkpoint' in array:
                    pending_checkpoint = None
        except OSError as error:
            print("Disconnected:", error)
        except Exception as error:
            print("Caught Exception:", error)
        finally:
            monitorServer.clear()
            if stream is not None:
                stream.close()
            if s is not None:
                s.close()
        time.sleep(3)
