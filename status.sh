#!/usr/bin/env bash
# ServerStatus 原生 systemd 安装与管理
sh_ver="2.0.2"
install_dir=/usr/local/ServerStatus
server_dir="$install_dir/server"
client_dir="$install_dir/clients"
web_dir="$install_dir/web"
server_conf="$server_dir/config.json"
server_env="$server_dir/config.conf"
server_bin="$server_dir/serverstatus"
client_script="$client_dir/client-linux.py"
unit_dir=/usr/lib/systemd/system
github_prefix=https://raw.githubusercontent.com/cppla/ServerStatus/main
script_path=${BASH_SOURCE[0]}

fail() {
  printf '错误：%s\n' "$*" >&2
  return 1
}

ask() {
  local prompt=$1 default=${2:-} answer
  printf '%s%s：' "$prompt" "${default:+ [$default]}" >&2
  IFS= read -r answer || [[ -n $answer ]] || return 1
  printf '%s\n' "${answer:-$default}"
}

port() {
  local value
  while value=$(ask "$1" "$2"); do
    if [[ $value =~ ^[0-9]{1,5}$ ]] && (( 10#$value >= 1 && 10#$value <= 65535 )); then
      printf '%d\n' "$((10#$value))"
      return 0
    fi
    printf '端口须为 1 至 65535 的十进制整数。\n' >&2
  done
  return 1
}

installed() {
  case $1 in
    server) [[ -x $server_bin ]] ;;
    client) [[ -f $client_script ]] ;;
    *) return 1 ;;
  esac
}

service_action() {
  local unit="status-$1.service" action=$2
  case $action in start|stop|restart) ;; *) fail "不支持的服务操作 $action"; return 1 ;; esac
  systemctl "$action" "$unit" || return 1
  if [[ $action != stop ]]; then
    systemctl is-active --quiet "$unit" || { fail "$unit 未启动，请查看 journalctl -u $unit"; return 1; }
  fi
}

uninstall_component() {
  local role=$1 unit="status-$1.service" answer backup was_enabled=0
  if ! installed "$role" && [[ ! -e $unit_dir/$unit ]]; then
    fail "$unit 未安装"; return 1
  fi
  if [[ $role == server ]]; then
    printf '卸载服务端程序，保留节点配置、月流量数据及自定义文件。\n'
  else
    printf '卸载客户端程序，另存一份含连接配置的脚本备份。\n'
  fi
  answer=$(ask '确认卸载？输入 y 继续' 'N') || return 1
  [[ $answer == [yY] ]] || { printf '已取消。\n'; return 0; }
  if [[ $role == client && -f $client_script ]]; then
    backup=$(mktemp "$client_script.bak.XXXXXX") || return 1
    cat -- "$client_script" > "$backup" || { rm -f -- "$backup"; return 1; }
    printf '客户端配置备份已保存到 %s\n' "$backup"
  fi
  if [[ -e $unit_dir/$unit ]] || systemctl is-active --quiet "$unit"; then
    if systemctl is-enabled --quiet "$unit"; then
      systemctl disable "$unit" || return 1
      was_enabled=1
    fi
    if ! systemctl stop "$unit"; then
      if (( was_enabled )); then systemctl enable "$unit" || return 1; fi
      return 1
    fi
  fi
  rm -f -- "$unit_dir/$unit" && systemctl daemon-reload || return 1
  if [[ $role == server ]]; then
    rm -f -- "$server_bin" "$web_dir/index.html" "$web_dir/favicon.svg" \
      "$web_dir"/css/{app,service-geo,service-list,service-map,service-range}.css \
      "$web_dir"/js/{app,service-geo,service-list,service-map,service-range}.js || return 1
  else
    rm -f -- "$client_script" || return 1
  fi
  printf '已卸载 %s。\n' "$unit"
}

ensure_tools() {
  local role=$1 tool package manager
  local tools=(curl) missing=() packages=()
  [[ $role == self ]] || tools+=(python3)
  [[ $role != server ]] || tools+=(go unzip)
  for tool in "${tools[@]}"; do
    command -v "$tool" >/dev/null || missing+=("$tool")
  done
  ((${#missing[@]})) || return 0
  for manager in apt-get dnf yum pacman; do
    command -v "$manager" >/dev/null && break
  done
  command -v "$manager" >/dev/null || { fail "请先安装依赖：${missing[*]}"; return 1; }
  for tool in "${missing[@]}"; do
    case "$manager:$tool" in
      apt-get:go) package=golang-go ;;
      dnf:go|yum:go) package=golang ;;
      pacman:python3) package=python ;;
      *) package=$tool ;;
    esac
    packages+=("$package")
  done
  case $manager in
    apt-get) apt-get update && apt-get install -y "${packages[@]}" ;;
    pacman) pacman -S --needed --noconfirm "${packages[@]}" ;;
    *) "$manager" -y install "${packages[@]}" ;;
  esac
}

download_file() {
  curl --fail --show-error --silent --location --proto '=https' --proto-redir '=https' --output "$2" "$1" &&
    [[ -s $2 ]]
}

# Parse literal settings without importing the installed probe or evaluating its code.
client_settings() {
  CLIENT_HOST="${client_host:-}" CLIENT_PORT="${client_port:-}" CLIENT_USER="${client_user:-}" CLIENT_PASS="${client_pass:-}" \
    python3 - "$1" "$2" "$client_script" <<'PY'
import ast
import os
from pathlib import Path
import re
import sys

mode, path, installed = sys.argv[1:]
labels = {"SERVER": "服务端", "PORT": "端口", "USER": "用户名", "PASSWORD": "密码"}
probe_options = ("CU", "CT", "CM", "PROBEPORT", "PROBE_PROTOCOL_PREFER", "PING_PACKET_HISTORY_LEN", "INTERVAL")
assignment = re.compile(r"^(" + "|".join((*labels, *probe_options)) + r")[ \t]*=[ \t]*(.*)$", re.M)
literal = re.compile(r"""("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[0-9]+)([ \t]*(?:#.*)?)""")

def settings(source):
    fields = {}
    for match in assignment.finditer(source):
        key = match[1]
        if key in fields:
            continue  # Later assignments apply environment overrides.
        token = literal.fullmatch(match[2])
        if not token:
            sys.exit("无法识别客户端配置项 " + key)
        fields[key] = (ast.literal_eval(token[1]), match.start(2), match.start(2) + token.end(1))
    if not labels.keys() <= fields.keys():
        sys.exit("客户端配置项不完整")
    return fields

target = Path(path)
source = target.read_text(encoding="utf-8")
fields = settings(source)
if mode == "show":
    for key, label in labels.items():
        print("{}：{}".format(label, fields[key][0]))
    sys.exit(0)
if mode == "update":
    old = settings(Path(installed).read_text(encoding="utf-8"))
    values = {k: old[k][0] for k in fields if k in old}
else:
    values = dict(SERVER=os.environ["CLIENT_HOST"], PORT=os.environ["CLIENT_PORT"],
                  USER=os.environ["CLIENT_USER"], PASSWORD=os.environ["CLIENT_PASS"])
    if mode == "configure":
        values = {k: v if v != "" else fields[k][0] for k, v in values.items()}
    if ":" in os.environ["CLIENT_USER"]:
        sys.exit("节点登录用户名不能包含冒号")
    if not re.fullmatch(r"[0-9]{1,5}", str(values["PORT"])) or not 1 <= int(values["PORT"]) <= 65535:
        sys.exit("端口必须为 1–65535 的整数")
    values["PORT"] = int(values["PORT"])
for key, (_, start, end) in sorted(fields.items(), key=lambda item: item[1][1], reverse=True):
    if key in values and values[key] != fields[key][0]:
        source = source[:start] + repr(values[key]) + source[end:]
compile(source, str(target), "exec")
target.write_text(source, encoding="utf-8")
PY
}

# Keep rollback copies until systemd confirms the new program started. No files in web/json are staged.
deploy_file() {
  local input=$1 dest=$2 mode=$3 index=${#destinations[@]} tmp
  mkdir -p -- "$(dirname -- "$dest")" || return 1
  if [[ -e $dest || -L $dest ]]; then
    [[ -f $dest ]] || { fail "目标不是普通文件：$dest"; return 1; }
    cp -a -- "$dest" "$stage/old/$index" || return 1
  fi
  tmp=$(mktemp "${dest%/*}/.status-install.XXXXXX") || return 1
  pending=$tmp
  cat -- "$input" > "$tmp" && chmod "$mode" "$tmp" || return 1
  if [[ $dest == "$client_script" && -f $dest ]]; then
    chown --reference="$dest" "$tmp" && chmod --reference="$dest" "$tmp" || return 1
  fi
  destinations+=("$dest")
  mv -fT -- "$tmp" "$dest" || return 1
  pending=
}

end_deploy() {
  local rc=$1 i errors=0
  trap - EXIT HUP INT TERM
  if ((rc != 0)); then
    if ((activation && !was_active)); then systemctl stop "$unit" >/dev/null 2>&1 || :; fi
    if ((enabling && !was_enabled)); then systemctl disable "$unit" >/dev/null 2>&1 || :; fi
    for ((i=${#destinations[@]}-1; i>=0; i--)); do
      if [[ -e $stage/old/$i || -L $stage/old/$i ]]; then
        if ! mv -fT -- "$stage/old/$i" "${destinations[i]}"; then
          printf '未能恢复 %s 到 %s。\n' "$stage/old/$i" "${destinations[i]}" >&2
          errors=1
        fi
      else
        rm -f -- "${destinations[i]}" || errors=1
      fi
    done
    if ((unit_changed)); then systemctl daemon-reload || errors=1; fi
    if ((activation && was_active)); then service_action "$role" restart || errors=1; fi
  fi
  [[ -z $pending ]] || rm -f -- "$pending"
  if ((errors)); then
    printf '自动恢复未完成。原文件保存在 %s/old。\n' "$stage" >&2
  else
    rm -rf -- "$stage"
  fi
  exit "$rc"
}

prepare_client() {
  local action=$1 hint='' host_default=127.0.0.1 user_default=s01 port_default=35601
  if [[ $action == configure ]]; then
    hint='（回车保留原值）'; host_default=; user_default=; port_default=
    cp -- "$client_script" "$stage/client" || return 1
  else
    download_file "$github_prefix/clients/client-linux.py" "$stage/client" &&
      download_file "$github_prefix/service/status-client.service" "$stage/unit" || return 1
  fi
  if [[ $action != update ]]; then
    client_host=$(ask "服务端地址$hint" "$host_default") || return 1
    if [[ $action == configure ]]; then
      client_port=$(ask "上报端口$hint" '') || return 1
    else
      client_port=$(port '上报端口' "$port_default") || return 1
    fi
    client_user=$(ask "用户名$hint" "$user_default") || return 1
    printf '节点密码%s：' "$hint" >&2
    IFS= read -rs client_pass || return 1
    printf '\n' >&2
    [[ $action != install || -n $client_pass ]] || { fail "请输入服务端配置的节点密码"; return 1; }
  fi
  client_settings "$action" "$stage/client"
}

prepare_server() {
  local action=$1 agent_port http_port
  download_file https://github.com/cppla/ServerStatus/archive/refs/heads/main.zip "$stage/main.zip" &&
    unzip -q "$stage/main.zip" -d "$stage" || return 1
  source_dir="$stage/ServerStatus-main"
  if ! (cd "$source_dir/server" && go build -trimpath -ldflags='-s -w' -o "$stage/serverstatus" .); then
    printf '服务端编译失败。请查看上面的 Go 输出，所需版本见下载源码的 server/go.mod：' >&2
    awk '$1 == "go" {print $2; exit}' "$source_dir/server/go.mod" >&2
    return 1
  fi
  [[ -x $stage/serverstatus && -s $source_dir/service/status-server.service && -s $source_dir/web/index.html ]] ||
    { fail "服务端程序、网页或 systemd 服务文件不完整"; return 1; }
  cp -- "$source_dir/service/status-server.service" "$stage/unit" || return 1
  if [[ $action == install && ! -e $server_conf ]]; then
    python3 - <<'PY' > "$stage/config.json" || return 1
import json
import secrets
node = dict(username="s01", password=secrets.token_hex(16), name="vps-1",
            type="KVM", host="azure", location="Hong Kong", monthstart=1)
print(json.dumps({"servers": [node]}, indent=2))
PY
  fi
  if [[ $action == install && ! -e $server_env ]]; then
    agent_port=$(port '客户端上报端口' 35601) && http_port=$(port 'Web 端口' 8080) || return 1
    [[ $agent_port != "$http_port" ]] || { fail "Web 和客户端上报端口必须不同"; return 1; }
    local token
    token=$(python3 -c 'import secrets; print(secrets.token_hex(24))') || return 1
    printf 'AGENT_ADDR=:%s\nHTTP_ADDR=:%s\nADMIN_TOKEN=%s\n' "$agent_port" "$http_port" "$token" > "$stage/config.conf" || return 1
  fi
}

deploy_component() (
  local role=$1 action=$2 unit="status-$1.service" artifact=$client_script
  local stage source_dir='' pending='' client_host='' client_port='' client_user='' client_pass=''
  local was_active=0 was_enabled=0 activation=0 enabling=0 unit_changed=0 asset
  local destinations=()
  [[ $role != server ]] || artifact=$server_bin
  if [[ $action == install && -e $artifact ]]; then fail "该组件已经安装"; return 1; fi
  if [[ $action != install && ! -f $artifact ]]; then fail "该组件尚未安装"; return 1; fi
  if [[ $action == configure ]]; then
    command -v python3 >/dev/null || { fail '修改客户端配置需要 Python 3'; return 1; }
  else
    ensure_tools "$role" || return 1
  fi
  mkdir -p -- "$install_dir" || return 1
  stage=$(mktemp -d "$install_dir/.deploy.XXXXXX") || return 1
  trap 'end_deploy "$?"' EXIT
  trap 'exit 130' HUP INT TERM
  mkdir "$stage/old" || return 1
  systemctl is-active --quiet "$unit" && was_active=1
  systemctl is-enabled --quiet "$unit" && was_enabled=1
  if [[ $role == server ]]; then
    prepare_server "$action" || return 1
    mkdir -p -- "$web_dir/json" || return 1
    find "$source_dir/web" -path "$source_dir/web/json" -prune -o -type f -print0 > "$stage/assets" || return 1
    while IFS= read -r -d '' asset; do
      deploy_file "$asset" "$web_dir/${asset#"$source_dir/web/"}" 0644 || return 1
    done < "$stage/assets"
    [[ ! -e $stage/config.json ]] || deploy_file "$stage/config.json" "$server_conf" 0600 || return 1
    [[ ! -e $stage/config.conf ]] || deploy_file "$stage/config.conf" "$server_env" 0600 || return 1
    deploy_file "$stage/serverstatus" "$server_bin" 0755 || return 1
  else
    prepare_client "$action" || return 1
    if [[ $action == configure ]] && cmp -s -- "$stage/client" "$client_script"; then return 0; fi
    deploy_file "$stage/client" "$client_script" 0600 || return 1
  fi
  if [[ $action != configure ]]; then
    deploy_file "$stage/unit" "$unit_dir/$unit" 0644 || return 1
    unit_changed=1
    systemctl daemon-reload || return 1
    if [[ $action == install ]]; then
      enabling=1
      systemctl enable "$unit" || return 1
    fi
  fi
  activation=1
  if [[ $action == install ]]; then
    service_action "$role" start || return 1
  else
    service_action "$role" restart || return 1
  fi
  if [[ $role == server && $action == install ]]; then
    printf '节点账号配置：%s\n服务端口和管理令牌：%s\n' "$server_conf" "$server_env"
  fi
)

install_component() { deploy_component "$1" install; }
update_component() { deploy_component "$1" update; }
configure_client() { deploy_component client configure; }
show_client() { client_settings show "$client_script"; }

update_self() (
  local staged
  ensure_tools self || return 1
  staged=$(mktemp "${script_path%/*}/.status-update.XXXXXX") || return 1
  trap 'rm -f -- "$staged"' EXIT
  download_file "$github_prefix/status.sh" "$staged" && bash -n "$staged" || return 1
  grep -Eq '^sh_ver="[0-9]+\.[0-9]+\.[0-9]+"' "$staged" || { fail "下载内容缺少脚本版本"; return 1; }
  chown --reference="$script_path" "$staged" && chmod --reference="$script_path" "$staged" &&
    mv -fT -- "$staged" "$script_path" || return 1
  printf '已更新 %s\n' "$script_path"
)
list_nodes() { server_settings list; }
configure_server() { server_settings edit; }

server_settings() {
  # Keep the menu input on fd 3 while Python reads the embedded program.
  python3 - "$1" "$server_conf" "$server_env" 3<&0 <<'PY'
import errno
import getpass
import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

mode, config_path, env_path = sys.argv[1:]
config = Path(config_path).resolve()
env = Path(env_path).resolve()
keyboard = os.fdopen(3, encoding='utf-8')
labels = dict(username='用户名', password='密码', name='节点名称', type='虚拟化',
              location='位置', monthstart='月结日')
fields = ('username', 'password', 'name', 'type', 'location', 'monthstart')


def prompt(label, default=''):
    print(label, end=' ', file=sys.stderr, flush=True)
    line = keyboard.readline()
    if not line:
        sys.exit('未收到输入，已取消')
    return line.rstrip('\r\n') or default


def contents(path):
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def replace(path, before, after):
    if contents(path) != before:
        sys.exit('文件已被其他程序修改，请重新打开菜单')
    if after is None:
        path.unlink()
        return
    fd, tmp = tempfile.mkstemp(prefix='.status-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as out:
            if before is not None:
                st = path.stat()
                os.fchown(out.fileno(), st.st_uid, st.st_gid)
                os.fchmod(out.fileno(), stat.S_IMODE(st.st_mode))
            out.write(after)
            out.flush()
            os.fsync(out.fileno())
        if contents(path) != before:
            sys.exit('文件已被其他程序修改，请重新打开菜单')
        os.replace(tmp, str(path))
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def wait_for_agent(expected):
    # Type=simple acknowledges the restart before either listener has bound.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            if running_api(expected):
                return True
        except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException, subprocess.CalledProcessError):
            pass
        time.sleep(0.1)
    return False


def save_local(path, before, after, action, new_agent=None, old_agent=None):
    def apply(expected):
        try:
            if subprocess.call(['systemctl', action, 'status-server']) != 0:
                return False
            return expected is None or wait_for_agent(expected)
        except OSError:
            return False

    active = subprocess.call(['systemctl', 'is-active', '--quiet', 'status-server']) == 0
    replace(path, before, after)
    if active and not apply(new_agent):
        replace(path, after, before)
        if not apply(old_agent):
            sys.exit('已还原原文件，但无法确认原服务恢复，请查看服务日志')
        sys.exit('服务未能应用新配置，已经还原原文件，请查看服务日志')


def listen_address(text, name, default):
    entries = list(re.finditer(r'(?m)^[ \t]*' + name + r'[ \t]*=[ \t]*([^\r\n]*)', text))
    match = entries[-1] if entries else None
    value = match.group(1).strip() if match else default
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
        value = value[1:-1]
    host, sep, port = value.rpartition(':')
    if not sep or not port.isdecimal() or any(c.isspace() for c in host):
        sys.exit('无法识别已有 {}，请检查 config.conf'.format(name))
    return match, host, port


def addresses(host):
    if not host:
        return {ipaddress.ip_address('0.0.0.0')}
    result = set()
    for entry in socket.getaddrinfo(host.strip('[]'), None, type=socket.SOCK_STREAM):
        ip = ipaddress.ip_address(entry[4][0].split('%')[0])
        result.add(getattr(ip, 'ipv4_mapped', None) or ip)
    return result


def change_port():
    before = contents(env)
    text = (before or b'').decode()
    match, host, old_port = listen_address(text, 'AGENT_ADDR', ':35601')
    new_port = prompt('Agent 监听端口（回车保留 {}）'.format(old_port), old_port)
    if not re.fullmatch('[0-9]{1,5}', new_port) or not 1 <= int(new_port) <= 65535:
        sys.exit('端口须为 1 至 65535 的整数')
    if int(old_port) == int(new_port):
        return
    _, http_host, http_port = listen_address(text, 'HTTP_ADDR', ':8080')
    if int(new_port) == int(http_port):
        agent_ips, http_ips = addresses(host), addresses(http_host)
        if agent_ips & http_ips or any(ip.is_unspecified for ip in agent_ips | http_ips):
            sys.exit('Agent 与 HTTP 监听地址和端口冲突')
    # Leave the old process and its config untouched for an occupied port.
    available = False
    for family, kind, proto, _, addr in socket.getaddrinfo(
            host.strip('[]') or None, int(new_port), type=socket.SOCK_STREAM, flags=socket.AI_PASSIVE):
        try:
            with socket.socket(family, kind, proto) as probe:
                # Linux needs reuse for recently closed connections. On BSD
                # a wildcard bind with reuse may overlap a live specific IP.
                if sys.platform.startswith('linux'):
                    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                probe.bind(addr)
                available = True
        except OSError as exc:
            if not host and exc.errno in (errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL):
                continue
            sys.exit('Agent 端口不可用，未修改配置：{}'.format(exc))
    if not available:
        sys.exit('没有可用的 Agent 监听地址')
    new_agent = '{}:{}'.format(host, int(new_port))
    line = 'AGENT_ADDR=' + new_agent
    if match:
        text = text[:match.start()] + line + text[match.end():]
    else:
        text += ('' if not text or text.endswith('\n') else '\n') + line + '\n'
    save_local(env, before, text.encode(), 'restart', new_agent, '{}:{}'.format(host, old_port))


def api_request(address, method, path, token='', data=None, revision='', timeout=8):
    host, port = address
    headers = {'Authorization': 'Bearer ' + token} if token else {}
    if revision:
        headers['X-Config-Revision'] = revision
    if data is not None:
        headers['Content-Type'] = 'application/json'
        data = json.dumps(data, ensure_ascii=False).encode()
    conn = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        conn.request(method, path, body=data, headers=headers)
        response = conn.getresponse()
        payload = json.loads(response.read())
        if response.status >= 400:
            raise ValueError('管理 API 请求失败（{}），{}'.format(response.status, payload.get('error', '请检查配置')))
        return payload
    finally:
        conn.close()


def running_api(expected_agent=None):
    # Read the live unit's effective environment, including systemd drop-ins.
    if subprocess.call(['systemctl', 'is-active', '--quiet', 'status-server']) != 0:
        return None
    output = subprocess.check_output(['systemctl', 'show', '-p', 'MainPID', 'status-server'], universal_newlines=True)
    pid = output.strip().split('=')[-1]
    if not pid.isdigit() or int(pid) == 0:
        return None
    proc = Path('/proc') / pid
    values = dict(item.split(b'=', 1) for item in (proc / 'environ').read_bytes().split(b'\0') if b'=' in item)
    token = values.get(b'ADMIN_TOKEN', b'').decode()
    if not token and expected_agent is None:
        return None
    addr = values.get(b'HTTP_ADDR', b':8080').decode()
    args = [a.decode() for a in (proc / 'cmdline').read_bytes().split(b'\0')]
    for i, arg in enumerate(args[:-1]):
        if arg in ('--http', '-http'):
            addr = args[i + 1]
        elif arg.startswith(('--http=', '-http=')):
            addr = arg.split('=', 1)[1]
    host, _, port = addr.rpartition(':')
    host = host.strip('[]')
    if host in ('', '0.0.0.0', '::'):
        host = '::1' if host == '::' else '127.0.0.1'
    # Pin a numeric local address before sending credentials. A route to a
    # remote destination uses a different local source address.
    for family, _, _, _, dest in socket.getaddrinfo(host, int(port), type=socket.SOCK_DGRAM):
        with socket.socket(family, socket.SOCK_DGRAM) as route:
            route.connect(dest)
            if ipaddress.ip_address(dest[0]).is_loopback or route.getsockname()[0] == dest[0]:
                numeric = dest[0] + ('%' + str(dest[3]) if family == socket.AF_INET6 and dest[3] else '')
                address = numeric, int(port)
                break
    else:
        raise ValueError('HTTP_ADDR 未解析到本机地址，已取消')
    health = api_request(address, 'GET', '/api/health', timeout=0.5 if expected_agent else 8)
    advertised = Path(health['configPath'])
    if not advertised.is_absolute():
        advertised = proc / 'cwd' / advertised
    if health['service']['pid'] != int(pid) or advertised.resolve() != config:
        raise ValueError('管理端口和本机 systemd 服务不匹配，已取消')
    if expected_agent is not None:
        return health['agent']['running'] and health['agent']['address'] == expected_agent
    return address, token


def nodes_menu():
    if mode == 'edit':
        print('1 添加节点　2 删除节点　3 修改用户名　4 修改密码　5 修改名称\n'
              '6 修改虚拟化　7 修改位置　8 修改月结日　9 修改全部　10 修改 Agent 监听端口')
        choice = prompt('请选择（回车取消）')
        if not choice:
            return
        if choice == '10':
            return change_port()
        if choice not in '1 2 3 4 5 6 7 8 9'.split():
            sys.exit('请输入 1 至 10')
    before = config.read_bytes()
    doc = json.loads(before)
    if not isinstance(doc.get('servers'), list):
        sys.exit('配置缺少有效的 servers 数组，未修改文件')
    endpoint = running_api() if mode == 'edit' else None
    if endpoint:
        address, token = endpoint
        snapshot = api_request(address, 'GET', '/api/config', token)
        # Retain edits on disk, but never submit a different node list or
        # silently clear a collection omitted from an older config file.
        current = snapshot['config']
        if [str(n['username']).strip() for n in doc['servers']] != [n['username'] for n in current['servers']]:
            sys.exit('磁盘节点与运行中的配置不一致，请检查并重载配置后再编辑')
        for key in ('monitors', 'sslcerts', 'watchdog'):
            if doc.get(key) is None:
                doc[key] = current[key]
    nodes = doc['servers']
    if mode == 'list' or choice != '1':
        print('节点总数 {}'.format(len(nodes)))
        for node in nodes:
            print('　'.join('{} {}'.format(labels[k], node.get(k, '')) for k in fields if mode == 'list' or k != 'password'))
    if mode == 'list':
        return
    adding = choice == '1'
    item = {'host': 'None'} if adding else None
    if not adding:
        username = prompt('现有节点用户名（回车取消）').strip()
        if not username:
            return
        item = next((n for n in nodes if str(n['username']).strip() == username), None)
        if item is None:
            sys.exit('找不到该用户名')
    if choice == '2':
        if len(nodes) == 1:
            sys.exit('至少保留一个节点')
        if prompt('删除后该节点的本期流量记录也会移除，输入 y 确认', 'n').lower() != 'y':
            return
        nodes.remove(item)
    else:
        keys = fields if choice in ('1', '9') else (fields[int(choice) - 3],)
        defaults = dict(username='', password='', name='Server 01', type='KVM', location='Hong Kong', monthstart=1)
        changes = {}
        for key in keys:
            old = item.get(key, defaults[key])
            hint = '回车保留' if not adding else '回车取消' if key == 'username' else '默认 ' + str(old)
            if key == 'password' and adding:
                hint = '必填'
            label = '{}（{}）'.format(labels[key], hint)
            value = ((getpass.getpass(label + ' ') or str(old)) if key == 'password' and keyboard.isatty()
                     else prompt(label, str(old))).strip()
            if adding and key == 'password' and not value:
                sys.exit('新节点需要设置登录密码')
            if not value:
                return
            if key == 'monthstart':
                if not re.fullmatch('[0-9]{1,2}', value) or not 1 <= int(value) <= 28:
                    sys.exit('月结日须为 1 至 28 的整数')
                value = int(value)
            changes[key] = value
        if 'username' in changes:
            new_id = changes['username']
            if (':' in new_id or '/' in new_id) and (adding or new_id != username):
                sys.exit('节点登录用户名不能包含冒号或斜杠')
            if any(n is not item and str(n['username']).strip() == new_id for n in nodes):
                sys.exit('该用户名已存在')
            if not adding and new_id != username:
                if prompt('新用户名会建立新的流量账本。保留账目请修改节点名称；继续改用户名请输入 y', 'n').lower() != 'y':
                    return
            if not endpoint and (adding or new_id != username):
                # stats.json may still belong to a deleted node with this login.
                changes['traffic_instance'] = secrets.token_hex(16)
        if not adding and all(item.get(k) == v for k, v in changes.items()):
            return
        item.update(changes)
        if adding:
            nodes.append(item)
    if endpoint:
        if contents(config) != before:
            sys.exit('配置文件已被修改，请重新打开菜单')
        api_request(address, 'PUT', '/api/config', token, doc, snapshot.get('revision', ''))
    else:
        save_local(config, before, (json.dumps(doc, ensure_ascii=False, indent=2) + '\n').encode(),
                   'reload-or-restart')
    print('节点配置已更新')


try:
    nodes_menu()
except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException, subprocess.CalledProcessError) as exc:
    sys.exit('设置失败：{}'.format(exc))
PY
}
menu_action() {
  local role=$1 choice=$2
  case $choice in
    1) install_component "$role" ;;
    2) update_component "$role" ;;
    3) uninstall_component "$role" ;;
    4) service_action "$role" start ;;
    5) service_action "$role" stop ;;
    6) service_action "$role" restart ;;
    7) if [[ $role == server ]]; then configure_server; else configure_client; fi ;;
  esac
}

main() {
  local role label other status choice
  case "${1:-c}" in
    c) role=client ;;
    s) role=server ;;
    *) printf '用法：bash status.sh [c|s]\n' >&2; return 2 ;;
  esac
  if (( $# > 1 )); then printf '用法：bash status.sh [c|s]\n' >&2; return 2; fi
  while :; do
    if [[ $role == server ]]; then label=服务端; other=客户端; else label=客户端; other=服务端; fi
    status=未安装
    if installed "$role"; then
      status=已安装
      if systemctl is-active --quiet "status-$role.service"; then status=运行中; fi
    fi
    printf '\nServerStatus %s · %s（%s）\n' "$sh_ver" "$label" "$status"
    printf '%s\n' '0. 更新管理脚本' '1. 安装' '2. 更新' '3. 卸载' '4. 启动' '5. 停止' '6. 重启' \
      '7. 修改配置' '8. 查看配置' '9. 查看日志' "10. 切换到${other}"
    choice=$(ask '选择 0–10' '') || return 1
    case $choice in
      10) if [[ $role == server ]]; then role=client; else role=server; fi; continue ;;
      0) script_path=$(realpath -- "$script_path") && update_self; return ;;
      8) if [[ $role == server ]]; then list_nodes; else show_client; fi; return ;;
      9) journalctl -u "status-$role.service" --no-pager -f; return ;;
      [1-7])
        if [[ $choice == 1 ]]; then
          mkdir -p -- "$install_dir" || return 1
        elif [[ $choice != 3 ]] && ! installed "$role"; then
          fail "${label}未安装"; return 1
        fi
        [[ -d $install_dir ]] || { fail "${label}未安装"; return 1; }
        (
          flock -n 9 || { fail '无法锁定安装目录，另一个管理操作可能仍在运行'; return 1; }
          menu_action "$role" "$choice"
        ) 9< "$install_dir"
        return ;;
      *) printf '请选择 0 至 10 的菜单项。\n' >&2; return 2 ;;
    esac
  done
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  main "$@"
fi
