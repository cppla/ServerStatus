import errno
import io
import runpy
import socket
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock


class NetworkObservationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with mock.patch.dict(sys.modules, psutil=mock.Mock()):
            cls.clients = [runpy.run_path(str(path)) for path in Path(__file__).parent.glob('client-*.py')]

    def test_vlan_counts_the_visible_parent_or_the_standalone_child(self):
        config = ('VLAN Dev name | VLAN ID\n'
                  'customer | 42 | eth0\ninner | 43 | customer\n'
                  'standalone | 44 | missing\ndotless | 45 | docker0\n')
        names = {'eth0', 'customer', 'inner', 'eth1.5', 'standalone', 'dotless', 'docker0', 'lo'}
        for client in self.clients:
            with mock.patch.object(sys, 'platform', 'linux'), \
                    mock.patch('builtins.open', return_value=io.StringIO(config)):
                self.assertEqual(client['counted_interfaces'](names), {'eth0', 'eth1.5', 'standalone', 'dotless'})
            with mock.patch.object(sys, 'platform', 'win32'), mock.patch('builtins.open') as opened:
                self.assertEqual(client['counted_interfaces']({'eth0', 'eth0.42'}), {'eth0', 'eth0.42'})
                opened.assert_not_called()

    def test_vlan_sysfs_fallback_uses_device_type(self):
        def open_info(path):
            if path == '/proc/net/vlan/config':
                raise FileNotFoundError(path)
            return io.StringIO('DEVTYPE=vlan\n' if '/customer/' in path else 'INTERFACE=eth0\n')

        def list_devices(path):
            if path == '/sys/class/net/customer':
                return ['lower_eth0']
            raise FileNotFoundError(path)

        for client in self.clients:
            with mock.patch.object(sys, 'platform', 'linux'), mock.patch('builtins.open', side_effect=open_info), \
                    mock.patch.object(client['os'], 'listdir', side_effect=list_devices):
                self.assertEqual(client['counted_interfaces']({'customer', 'eth0'}), {'eth0'})

    def test_bond_members_are_suppressed_only_if_the_master_is_counted(self):
        def open_info(path):
            if path == '/proc/net/vlan/config':
                return io.StringIO('wan.42 | 42 | wan\n')
            if path == '/sys/class/net/wan/bonding/slaves':
                return io.StringIO('eth1 eth2\n')
            raise FileNotFoundError(path)

        def list_devices(path):
            if path == '/proc/net/bonding':
                return ['wan']
            raise FileNotFoundError(path)

        for client in self.clients:
            with mock.patch.object(sys, 'platform', 'linux'), mock.patch('builtins.open', side_effect=open_info), \
                    mock.patch.object(client['os'], 'listdir', side_effect=list_devices):
                self.assertEqual(client['counted_interfaces']({'wan', 'eth1', 'eth2', 'wan.42'}), {'wan'})
                self.assertEqual(client['counted_interfaces']({'eth1', 'eth2'}), {'eth1', 'eth2'})

    def test_bridge_deduplicates_only_when_every_port_is_covered(self):
        ports = {
            'br0': ['eth0', 'eth1'], 'brsingle': ['eth0'], 'brmixed': ['eth0', 'veth123'],
            'brhidden': ['veth123'], 'brbond': ['uplink.42'], 'vmbr0': ['eth1'],
            'vmbr1': ['eth1', 'veth123'], 'brempty': [],
        }

        def list_devices(path):
            if path.endswith('/brif') and path.split('/')[-2] in ports:
                return ports[path.split('/')[-2]]
            if path == '/proc/net/bonding':
                return ['uplink']
            raise FileNotFoundError(path)

        def open_info(path):
            if path == '/proc/net/vlan/config':
                return io.StringIO('uplink.42 | 42 | uplink\ntenant | 20 | vmbr0\nother | 21 | vmbr1\n')
            if path == '/sys/class/net/uplink/bonding/slaves':
                return io.StringIO('enp2s0 enp3s0\n')
            raise FileNotFoundError(path)

        for client in self.clients:
            with mock.patch.object(sys, 'platform', 'linux'), mock.patch('builtins.open', side_effect=open_info), \
                    mock.patch.object(client['os'], 'listdir', side_effect=list_devices):
                counted = client['counted_interfaces']
                self.assertEqual(counted({'br0', 'eth0', 'eth1', 'veth123', 'lo'}), {'eth0', 'eth1'})
                self.assertEqual(counted({'brsingle', 'eth0'}), {'eth0'})
                self.assertEqual(counted({'br0', 'eth0'}), {'br0', 'eth0'})
                self.assertEqual(counted({'brmixed', 'eth0', 'veth123'}), {'brmixed', 'eth0'})
                self.assertEqual(counted({'brhidden', 'veth123'}), {'brhidden'})
                self.assertEqual(counted({'brempty', 'eth0'}), {'brempty', 'eth0'})
                self.assertEqual(counted({'brbond', 'uplink.42', 'uplink', 'enp2s0', 'enp3s0'}), {'uplink'})
                self.assertEqual(counted({'tenant', 'vmbr0', 'eth1'}), {'eth1'})
                self.assertEqual(counted({'tenant', 'vmbr0'}), {'tenant'})
                self.assertEqual(counted({'other', 'vmbr1', 'eth1', 'veth123'}), {'other', 'eth1'})
                self.assertEqual(counted({'br-test', 'veth123', 'eth0'}), {'eth0'})

    def test_speed_ignores_history_of_new_and_reappearing_interfaces(self):
        for client in self.clients:
            speed = client['update_net_speed']
            with mock.patch.dict(speed.__globals__, netSpeed={'clock': None, 'counters': {}}):
                self.assertEqual(speed({1: (10, 20)}, 1), (0, 0))
                self.assertEqual(speed({1: (13, 27), 2: (5000, 8000)}, 2), (3, 7))
                self.assertEqual(speed({2: (5010, 8005)}, 3), (10, 5))
                self.assertEqual(speed({1: (300, 700), 2: (0, 8020)}, 4), (0, 15))
                self.assertEqual(speed({1: (320, 710), 2: (3, 8024)}, 5), (23, 14))

    def test_multi_address_monitor_tries_preferred_candidates_then_other_family(self):
        addresses = [
            (socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('fe80::1', 80, 0, 2)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.1', 80)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.2', 80)),
        ]
        for client in self.clients:
            probe = client['monitor_latency']
            with mock.patch.dict(probe.__globals__, PROBE_PROTOCOL_PREFER='ipv4'), \
                    mock.patch.object(socket, 'getaddrinfo', return_value=addresses), \
                    mock.patch.object(socket, 'socket') as create, \
                    mock.patch.object(client['timeit'], 'default_timer', side_effect=(1, 2, 3, 3.125)):
                connect = create.return_value.__enter__.return_value.connect
                connect.side_effect = [ConnectionRefusedError(), TimeoutError(), None]
                state = {'type': 'http', 'host': 'http://example.test/'}
                self.assertEqual(probe(state, threading.Event()), 125)
                self.assertEqual(connect.call_args_list, [mock.call(addresses[i][4]) for i in (1, 2, 0)])

    def test_connection_close_wakes_long_sleeping_monitor(self):
        entered_wait = threading.Event()

        class MonitorStop(threading.Event):
            def wait(self, timeout=None):
                entered_wait.set()
                return super().wait(timeout)

        for client in self.clients:
            entered_wait.clear()
            stopped = MonitorStop()
            state = {'type': 'tcp', 'host': 'localhost:80'}
            probe = client['_monitor_thread']
            with mock.patch.dict(probe.__globals__, monitorServer={'name': state}, monitor_latency=lambda *_: 3):
                worker = threading.Thread(target=probe, args=('name', state, 3600, stopped), daemon=True)
                worker.start()
                try:
                    self.assertTrue(entered_wait.wait(2))
                finally:
                    stopped.set()
                    worker.join(2)
                self.assertFalse(worker.is_alive())

    def test_probe_uses_the_requested_address_family_and_tries_each_address(self):
        for client in self.clients:
            for version, family, addresses in (
                (4, socket.AF_INET, [('192.0.2.1', 80), ('192.0.2.2', 80)]),
                (6, socket.AF_INET6, [('fe80::1', 80, 0, 3), ('fe80::2', 80, 0, 4)]),
            ):
                candidates = [(family, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', a) for a in addresses]
                with mock.patch.object(socket, 'getaddrinfo', return_value=candidates) as resolve, \
                        mock.patch.object(socket, 'socket') as create:
                    probe = create.return_value.__enter__.return_value
                    probe.connect.side_effect = [TimeoutError(), None]
                    self.assertTrue(client['get_network'](version))
                    resolve.assert_called_once_with('ipv{}.google.com'.format(version), 80, family, socket.SOCK_STREAM)
                    self.assertEqual(create.call_args_list, [mock.call(family, socket.SOCK_STREAM, socket.IPPROTO_TCP)] * 2)
                    self.assertEqual(probe.connect.call_args_list, [mock.call(a) for a in addresses])
                with mock.patch.object(socket, 'getaddrinfo', side_effect=socket.gaierror()), \
                        mock.patch.object(socket, 'socket') as create:
                    self.assertFalse(client['get_network'](version))
                    create.assert_not_called()

    def test_probe_timeout_invalidates_rtt_until_recovery(self):
        for client in self.clients:
            probe = client['_ping_thread']
            latencies = {mark: -1 for mark in client['pingTime']}
            self.assertEqual(client['pingTime'], latencies)
            observations = []

            def after_sample(_):
                observations.append((latencies['189'], client['lostRate']['189']))
                if len(observations) == 3:
                    raise StopIteration

            with mock.patch.dict(probe.__globals__, PING_PACKET_HISTORY_LEN=1, pingTime=latencies), \
                    mock.patch.object(socket, 'create_connection', side_effect=[
                        mock.Mock(), TimeoutError(), ConnectionRefusedError(errno.ECONNREFUSED, 'refused')]), \
                    mock.patch.object(client['timeit'], 'default_timer', side_effect=[0, .125, 1, 2, 2.25]), \
                    mock.patch.object(client['time'], 'sleep', side_effect=after_sample), self.assertRaises(StopIteration):
                probe('::1', '189', 80)
            self.assertEqual(observations, [(125, 0.0), (-1, 1.0), (250, 0.0)])

    def test_counting_does_not_create_ps_helpers_and_handles_process_exit(self):
        for client in self.clients:
            with mock.patch.object(sys, 'platform', 'linux'), \
                    mock.patch.object(client['os'], 'listdir', side_effect=[['1', '2', 'net'], ['1', '3'], FileNotFoundError()]), \
                    mock.patch.object(client['subprocess'], 'check_output', return_value=b'tcp ESTAB\nudp ESTAB\n') as command:
                self.assertEqual(client['tupd'](), (1, 1, 2, 2))
                command.assert_called_once_with(['ss', '-Hntu'], stderr=client['subprocess'].DEVNULL)


if __name__ == '__main__':
    unittest.main()
