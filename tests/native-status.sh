#!/usr/bin/env bash
# Exercise the native installer without touching system services or installation paths.
set -e
repo=$(cd "$(dirname "$0")/.." && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
source "$repo/status.sh"

install_dir="$root/installation"
server_dir="$install_dir/server"
client_dir="$install_dir/clients"
web_dir="$install_dir/web"
server_conf="$server_dir/config.json"
server_env="$server_dir/config.conf"
server_bin="$server_dir/serverstatus"
client_script="$client_dir/client-linux.py"
unit_dir="$root/units"
mkdir -p "$server_dir" "$client_dir" "$web_dir/json" "$unit_dir"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$server_bin"
chmod 0755 "$server_bin"
cat > "$client_script" <<'PY'
# installed client
SERVER = "127.0.0.1"
PORT = 7890
USER = "node"
PASSWORD = "fixture"
PY
cp "$client_script" "$root/original-client"
echo 'server unit' > "$unit_dir/status-server.service"
echo 'client unit' > "$unit_dir/status-client.service"
echo 'HTTP_ADDR=:8080' > "$server_env"
echo '{"updated":1234}' > "$web_dir/json/stats.json"
echo 'existing web page' > "$web_dir/index.html"
cp "$server_bin" "$root/original-binary"
cp "$server_env" "$root/original-env"
cp "$web_dir/json/stats.json" "$root/original-stats"

# Input deliberately has one line, shuffled fields and extra application data.
printf '%s\n' '{"monitors":[],"servers":[{"name":"old","custom":"keep","password":"fixture","username":"s1"}],"extra":[1]}' > "$server_conf"
cp "$server_conf" "$root/original-config"
ensure_tools() { :; }
mkdir "$root/bin"
export PATH="$root/bin:$PATH" root client_script
cat > "$root/bin/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$root/systemctl.log"
case "$1" in
  show) echo 0 ;;
  is-active) [[ -e $root/active ]] ;;
  stop) [[ ! -e $root/deny-stop ]] && rm -f "$root/active" ;;
  restart|start)
    if [[ -e $root/reject-new-client ]] && ! cmp -s "$root/original-client" "$client_script"; then
      rm -f "$root/active"; exit 1
    fi
    touch "$root/active" ;;
esac
MOCK
chmod 0755 "$root/bin/systemctl"
download_file() {
  printf 'incomplete download' > "$2"
  return 1
}
unexpected() { echo "$*" >&2; exit 1; }

name='北京 "A&B" / \ 节点'
configure_server <<< "$(printf '%s\n' 5 s1 "$name")"
python3 - "$root/original-config" "$server_conf" "$name" <<'PY'
import json
import sys
from pathlib import Path

before, after = (json.loads(Path(p).read_text()) for p in sys.argv[1:3])
before["servers"][0]["name"] = sys.argv[3]
assert after == before, after
PY
cp "$server_conf" "$root/edited-config"
if configure_server <<< $'10\n8080'; then unexpected 'accepted an Agent port already in use by HTTP'; fi
cmp "$root/original-env" "$server_env"

# A different process can hold the requested port even with the service down.
python3 - "$repo" "$server_conf" "$server_env" <<'PY'
import socket
import subprocess
import sys
from contextlib import ExitStack

with ExitStack() as sockets:
    port = 0
    while port in (0, 8080, 35601):
        listener = sockets.enter_context(socket.socket())
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    listener.listen()
    command = 'source "$1/status.sh"; server_conf=$2; server_env=$3; configure_server'
    result = subprocess.run(['bash', '-c', command, 'bash', *sys.argv[1:]],
                            input=f'10\n{port}\n', text=True, capture_output=True)
    assert result.returncode != 0 and 'Agent 端口不可用' in result.stderr, result
PY
cmp "$root/original-env" "$server_env"

for login in 'bad/name' 'bad:name'; do
  if configure_server <<< "$(printf '%s\n' 1 "$login" fixture two KVM CN 1)"; then
    unexpected 'accepted an invalid login'
  fi
done
cmp "$root/edited-config" "$server_conf"
configure_server <<< $'1\ns2\nfixture\ntwo\nKVM\nCN\n1'
cp "$server_conf" "$root/first-s2"
configure_server <<< $'5\ns2\nrenamed'
cp "$server_conf" "$root/renamed-s2"
configure_server <<< $'2\ns2\ny'
configure_server <<< $'1\ns2\nfixture\ntwo\nKVM\nCN\n1'
python3 - "$root/first-s2" "$root/renamed-s2" "$server_conf" <<'PY'
import json
import sys
from pathlib import Path

first, renamed, new = [json.loads(Path(p).read_text())['servers'] for p in sys.argv[1:]]
assert first[0] == renamed[0] == new[0] and 'traffic_instance' not in first[0]
assert first[1]['traffic_instance'] == renamed[1]['traffic_instance']
assert new[1]['traffic_instance'] and first[1]['traffic_instance'] != new[1]['traffic_instance']
PY
cmp "$root/original-stats" "$web_dir/json/stats.json"
cp "$root/edited-config" "$server_conf"

touch "$root/active"
: > "$root/systemctl.log"
if update_component server; then unexpected 'failed download returned success'; fi
if grep -Eq '(^| )(stop|start|restart)( |$)' "$root/systemctl.log"; then
  unexpected 'download failure interrupted the service'
fi
cmp "$root/original-binary" "$server_bin"
grep -Fxq 'server unit' "$unit_dir/status-server.service"
grep -Fxq 'existing web page' "$web_dir/index.html"

# Fail after the replacement client and unit have been installed.
download_file() { cp "$repo/${1#"$github_prefix/"}" "$2"; }
touch "$root/reject-new-client"
if update_component client; then unexpected 'failed restart returned success'; fi
cmp "$root/original-client" "$client_script"
grep -Fxq 'client unit' "$unit_dir/status-client.service"
[[ $(grep -c 'restart status-client.service' "$root/systemctl.log") == 2 ]]
[[ -e $root/active ]]

touch "$root/deny-stop"
if uninstall_component server <<< y; then unexpected 'failed service stop returned success'; fi
cmp "$root/original-binary" "$server_bin"
grep -Fxq 'server unit' "$unit_dir/status-server.service"
rm "$root/deny-stop"
uninstall_component server <<< y
[[ ! -e $server_bin && ! -e $unit_dir/status-server.service ]]
cmp "$root/edited-config" "$server_conf"
cmp "$root/original-env" "$server_env"
cmp "$root/original-stats" "$web_dir/json/stats.json"
cmp "$root/original-client" "$client_script"
grep -Fxq 'client unit' "$unit_dir/status-client.service"

if (main bad-argument) </dev/null; then unexpected 'unknown argument returned success'; fi
if (main c) <<< bad-choice; then unexpected 'unknown menu option returned success'; fi
