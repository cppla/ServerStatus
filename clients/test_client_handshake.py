import io
import json
import runpy
import socket
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


class ChunkStream(io.RawIOBase):
    def __init__(self, chunks):
        self.chunks = iter(chunks)

    def readable(self):
        return True

    def readinto(self, buffer):
        chunk = next(self.chunks, b'')
        buffer[:len(chunk)] = chunk
        return len(chunk)


class ClientHandshakeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import psutil
        except ImportError:
            sys.modules.setdefault('psutil', types.ModuleType('psutil'))
        cls.clients = {
            path.name: runpy.run_path(str(path))
            for path in Path(__file__).parent.glob('client-*.py')
        }

    def test_report_stream_keeps_slow_samples_alive_and_wakes_on_disconnect(self):
        for name, client in self.clients.items():
            globals_ = client['ReportStream']._keepalive.__globals__
            local, remote = socket.socketpair()
            with self.subTest(name=name), patch.dict(globals_, KEEPALIVE_INTERVAL=0.02), local, remote:
                remote.settimeout(2)
                stream = client['ReportStream'](local)
                try:
                    with remote.makefile('rb') as reader:
                        self.assertEqual(reader.readline(), b'pong off\n')
                        stream.send_report({'network_in': 123})
                        line = reader.readline()
                        while line == b'pong off\n':
                            line = reader.readline()
                        self.assertTrue(line.startswith(b'update '))
                        self.assertEqual(json.loads(line[len(b'update '):]), {'network_in': 123})
                    remote.close()
                    with self.assertRaises(ConnectionError):
                        stream.wait_for_sample(2)
                finally:
                    stream.close()
                self.assertFalse(stream.worker.is_alive())

    def test_heartbeat_does_not_interrupt_a_report_or_keep_a_stalled_sampler_alive(self):
        for name, client in self.clients.items():
            started = threading.Event()
            release = threading.Event()
            heartbeat = threading.Event()

            def sendall(data):
                if data.startswith(b'update '):
                    started.set()
                    release.wait(2)
                else:
                    heartbeat.set()

            globals_ = client['ReportStream']._keepalive.__globals__
            with self.subTest(name=name), patch.dict(globals_, KEEPALIVE_INTERVAL=0.01):
                conn = Mock()
                conn.sendall.side_effect = sendall
                stream = client['ReportStream'](conn)
                thread = threading.Thread(target=stream.send_report, args=({},))
                try:
                    thread.start()
                    self.assertTrue(started.wait(2))
                    heartbeat.clear()
                    self.assertFalse(heartbeat.wait(0.05))
                    release.set()
                    thread.join(2)
                    self.assertTrue(heartbeat.wait(2))
                    with stream.lock:
                        stream.last_report = time.monotonic() - globals_['INTERVAL'] - 21
                    self.assertTrue(stream.stopped.wait(2))
                finally:
                    release.set()
                    thread.join(2)
                    stream.close()

    def test_all_monitors_arrive_across_tcp_boundaries(self):
        monitors = [
            {'name': '监控 } ' + str(i), 'host': '127.0.0.1:80', 'interval': 5,
             'type': 'tcp', 'monitor': i}
            for i in range(20)
        ]
        for name, client in self.clients.items():
            for count in (0, len(monitors)):
                for ending, marker in ((b'\n', 'monitors end'), (b'\n', '1'), (b'\n\0\0', '1'), (b'\r\n\0', '1')):
                    lines = [
                        'Authentication required:', 'Authentication successful. Access granted.',
                        'You are connecting via: IPv6',
                    ]
                    lines.extend(json.dumps(m, ensure_ascii=False) for m in monitors[:count])
                    lines.append(marker)
                    payload = ending.join(line.encode() for line in lines) + ending
                    for chunk_size in (1, 73, len(payload)):
                        with self.subTest(name=name, count=count, ending=ending, marker=marker, size=chunk_size):
                            chunks = (payload[i:i+chunk_size] for i in range(0, len(payload), chunk_size))
                            conn = Mock()
                            conn.makefile.return_value = io.BufferedReader(ChunkStream(chunks))
                            self.assertEqual(client['agent_handshake'](conn, 's01', 'pass:word'), (4, monitors[:count]))
                            self.assertEqual(
                                [call[0][0] for call in conn.sendall.call_args_list],
                                [b's01:pass:word\n', b'pong on\nmonitors end\npong off\n'],
                            )

    def test_disconnect_during_monitor_does_not_start_partial_configuration(self):
        data = (b'Authentication required:\nAuthentication successful. Access granted.\n'
                b'You are connecting via: IPv4\n{"monitor":0')
        for name, client in self.clients.items():
            with self.subTest(name=name):
                conn = Mock()
                conn.makefile.return_value = io.BytesIO(data)
                with self.assertRaises(ConnectionError):
                    client['agent_handshake'](conn, 's01', 'secret')

    def test_duplicate_monitor_names_keep_their_own_targets(self):
        configured = ['web', 'web', 'web (2)', 'web', 'web (2)', '独立']
        displayed = ['web', 'web (3)', 'web (2)', 'web (4)', 'web (2) (2)', '独立']
        hosts = [f'127.0.0.1:{8000+i}' for i in range(len(configured))]
        for name, client in self.clients.items():
            for names, marker in ((configured, '1'), (displayed, 'monitors end')):
                with self.subTest(client=name, marker=marker):
                    lines = ['Authentication required:', 'Authentication successful. Access granted.',
                             'You are connecting via: IPv4']
                    lines.extend(json.dumps(dict(name=n, host=h, type='tcp', interval=5)) for n, h in zip(names, hosts))
                    conn = Mock()
                    conn.makefile.return_value = io.BytesIO(('\n'.join(lines + [marker, ''])).encode())
                    _, monitors = client['agent_handshake'](conn, 's01', 'secret')
                    self.assertEqual([(m['name'], m['host']) for m in monitors], list(zip(displayed, hosts)))

    def test_inflight_probe_cannot_write_to_reconnected_monitor(self):
        for name, client in self.clients.items():
            with self.subTest(name=name):
                old = {'host': '[::1]:80', 'type': 'tcp', 'latency': 100}
                new = dict(old, latency=200)
                states = client['monitorServer']

                stopped = threading.Event()

                def reconnect(*args):
                    states['probe'] = new
                    stopped.set()
                    return 500

                with patch.dict(states, probe=old), patch.dict(client['_monitor_thread'].__globals__, monitor_latency=reconnect):
                    client['_monitor_thread']('probe', old, 60, stopped)
                self.assertEqual(old['latency'], 500)
                self.assertEqual(new['latency'], 200)

    def test_monitor_timeout_is_distinct_from_pending_and_fast_success(self):
        for name, client in self.clients.items():
            with self.subTest(name=name):
                state = {'type': 'tcp', 'host': '[::1]:1234'}
                states = client['monitorServer']
                self.assertEqual(client['monitor_value'](state), 'pending')
                stopped = threading.Event()

                def timeout(*args):
                    stopped.set()
                    raise TimeoutError()

                with patch.dict(states, probe=state), patch.dict(client['_monitor_thread'].__globals__, monitor_latency=timeout):
                    client['_monitor_thread']('probe', state, 1, stopped)
                self.assertEqual(client['monitor_value'](state), 'failed')

    def test_tcp_monitor_url_and_plain_address_reach_the_same_port(self):
        with socket.create_server(('127.0.0.1', 0)) as listener:
            address = '127.0.0.1:' + str(listener.getsockname()[1])
            listener.settimeout(2)
            for name, client in self.clients.items():
                for target in [address, 'tcp://' + address, 'TCP://' + address + '/']:
                    with self.subTest(name=name, target=target):
                        state = {'type': 'tcp', 'host': target}
                        self.assertGreaterEqual(client['monitor_latency'](state, threading.Event()), 0)
                        listener.accept()[0].close()
                for target in ['tcp://[::1]:443', '[::1]:443', '::1:443']:
                    self.assertEqual(client['monitor_target']('tcp', target), ('::1', 443))

    def test_http_and_https_ipv6_literals_connect_to_explicit_port(self):
        try:
            listener = socket.create_server(('::1', 0), family=socket.AF_INET6)
        except OSError as error:
            self.skipTest(f'IPv6 loopback unavailable: {error}')
        with listener:
            port = listener.getsockname()[1]
            listener.settimeout(2)
            for name, client in self.clients.items():
                for kind, default_port in [('http', 80), ('https', 443)]:
                    with self.subTest(name=name, kind=kind):
                        self.assertEqual(client['monitor_target'](kind, f'{kind}://[::1]/'), ('::1', default_port))
                        state = {'type': kind, 'host': f'{kind}://[::1]:{port}/status'}
                        with patch.object(client['timeit'], 'default_timer', side_effect=(1.0, 1.0005)):
                            state['latency'] = client['monitor_latency'](state, threading.Event())
                        self.assertEqual(client['monitor_value'](state), '0ms')
                        listener.accept()[0].close()


if __name__ == '__main__':
    unittest.main()
