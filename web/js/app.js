const SORT_PREFERENCE_KEY = 'serverstatusSortPreference';
const sessionPreferences = new Map();
function readPreference(key){
  if(sessionPreferences.has(key)) return sessionPreferences.get(key);
  try{ return localStorage.getItem(key); }catch(_err){ return null; }
}
function savePreference(key, value){
  try{
    localStorage.setItem(key, value);
    sessionPreferences.delete(key);
  }catch(_err){
    sessionPreferences.set(key, value);
  }
}

function loadSortPreference(){
  const fallback = { sort: 'config', dir: 'asc' };
  try{
    const saved = JSON.parse(readPreference(SORT_PREFERENCE_KEY) || 'null');
    const sortFields = Array.from(document.getElementById('sortSelect').options, option => option.value);
    if(saved && sortFields.includes(saved.sort) && (saved.dir === 'asc' || saved.dir === 'desc')) return saved;
  }catch(_err){}
  return fallback;
}

const initialSortPreference = loadSortPreference();
const S = {
  updated: 0,
  servers: [],
  monitorTargets: [],
  ssl: [],
  hist: {},
  loadHist: {},
  openDetailKey: null,
  activeTab: 'servers',
  osOptionsSignature: '',
  suppressStatsReloadUntil: 0,
  filters: { query: '', status: 'all', os: 'all', ...initialSortPreference },
  admin: {
    token: readPreference('serverstatusAdminToken') || '',
    connected: false,
    config: null,
    revision: '',
    selectedType: 'servers',
    selectedIndex: -1,
    queries: { servers:'', monitors:'', sslcerts:'', watchdog:'' },
    queryHeights: { servers:0, monitors:0, sslcerts:0, watchdog:0 },
    saving: false
  }
};

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const num = (v) => typeof v === 'number' && Number.isFinite(v) ? v : 0;
const hasReading = (v) => Number.isFinite(v) && v >= 0;
const percentLabel = (v) => hasReading(v) ? v.toFixed(0) + '%' : '—';

function debounce(fn, wait){
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = 0;
      fn(...args);
    }, wait);
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    timer = 0;
  };
  return wrapped;
}
const compactLayoutQuery = window.matchMedia('(max-width: 700px)');
function isCompactLayout(){ return compactLayoutQuery.matches; }
function clearHTML(id){
  const el = $(id);
  if(el && el.innerHTML) el.innerHTML = '';
}
function htmlElement(html){
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function humanMinMBFromKiB(kib){ return hasReading(kib) ? humanMinMBFromB(kib * 1024) : '—'; }
function humanMinMBFromMiB(mib){ return hasReading(mib) ? humanMinMBFromB(mib * 1024 * 1024) : '—'; }
function humanMinMBFromB(bytes){ return humanBytes(bytes, 1000 * 1000); }
function humanMinKBFromB(bytes){ return humanBytes(bytes, 1000); }
function humanBytes(bytes, minUnit = 1){
  if(!hasReading(bytes)) return '—';
  const units = ['B','KB','MB','GB','TB','PB'];
  let index = minUnit >= 1000 * 1000 ? 2 : minUnit >= 1000 ? 1 : 0;
  let divisor = Math.pow(1000, index);
  let value = Math.max(0, bytes) / divisor;
  while(value >= 1000 && index < units.length - 1){ value /= 1000; index++; }
  const out = index === 0 || value >= 100 ? value.toFixed(0) : value.toFixed(1);
  return out + units[index];
}
function cpuCores(s){
  const value = Number(s?.cpu_cores ?? s?.cpu_core ?? s?.cpu_count ?? s?.cores ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
function cpuCoreLabel(s){
  const cores = cpuCores(s);
  return cores > 0 ? `${cores}C` : '';
}
function memoryGbLabel(s){
  const kb = Number(s?.memory_total ?? 0);
  if(!Number.isFinite(kb) || kb <= 0) return '';
  return `${Math.max(1, Math.round(kb / 1024 / 1024))}G`;
}
function serverSpecLabel(s){
  const cores = cpuCoreLabel(s);
  if(!cores) return '';
  return `${cores}${memoryGbLabel(s)}`;
}
function cpuModelLabel(s){
  return String(s?.cpu_model || '').trim();
}
function shortCpuModel(model){
  const raw = String(model || '').trim();
  if(!raw) return '';
  const text = raw
    .replace(/\((?:R|TM|C)\)/gi, '')
    .replace(/\s+@.*$/g, '')
    .replace(/\b(?:CPU|Processor)\b/gi, '')
    .replace(/\b\d+\s*-?\s*Core\b/gi, '')
    .replace(/\b\d+\s*-?\s*Thread\b/gi, '')
    .replace(/\b(?:Intel|AMD)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text || raw;
}
function humanAgo(ts){
  if(!ts) return '-';
  const sec = Math.max(0, Math.floor(Date.now() / 1000 - Number(ts)));
  if(sec < 60) return '几秒前';
  const min = Math.floor(sec / 60);
  if(min < 60) return `${min} 分钟前`;
  return `${Math.floor(min / 60)} 小时前`;
}

function osClass(os){
  if(!os) return '';
  const v = String(os).toLowerCase();
  const pick = (k)=>' os-'+k;
  if(v.includes('ubuntu')) return pick('ubuntu');
  if(v.includes('debian')) return pick('debian');
  if(v.includes('centos')) return pick('centos');
  if(v.includes('rocky')) return pick('rocky');
  if(v.includes('alma')) return pick('almalinux');
  if(v.includes('arch')) return pick('arch');
  if(v.includes('alpine')) return pick('alpine');
  if(v.includes('fedora')) return pick('fedora');
  if(v.includes('rhel') || v.includes('redhat')) return pick('rhel');
  if(v.includes('suse')) return pick('suse');
  if(v.includes('amazon')) return pick('amazon');
  if(v.includes('freebsd')) return pick('freebsd');
  if(v.includes('openbsd')) return pick('openbsd');
  if(v.includes('bsd')) return pick('bsd');
  if(v.includes('darwin') || v.includes('os x') || v.includes('osx') || v.includes('apple') || v.includes('mac')) return pick('darwin');
  if(v.includes('win')) return pick('windows');
  if(v.includes('linux')) return pick('linux');
  return pick(v.replace(/[^a-z0-9_-]+/g,'-').slice(0,20));
}
function osLabel(os){
  if(!os) return '';
  const v = String(os).toLowerCase();
  if(v.includes('ubuntu')) return 'Ubuntu';
  if(v.includes('debian')) return 'Debian';
  if(v.includes('centos')) return 'CentOS';
  if(v.includes('rocky')) return 'Rocky Linux';
  if(v.includes('alma')) return 'AlmaLinux';
  if(v.includes('rhel') || v.includes('redhat')) return 'Red Hat Enterprise Linux';
  if(v.includes('arch')) return 'Arch Linux';
  if(v.includes('alpine')) return 'Alpine Linux';
  if(v.includes('fedora')) return 'Fedora';
  if(v.includes('amazon')) return 'Amazon Linux';
  if(v.includes('suse')) return 'SUSE Linux';
  if(v.includes('freebsd')) return 'FreeBSD';
  if(v.includes('openbsd')) return 'OpenBSD';
  if(v.includes('bsd')) return 'BSD';
  if(v.includes('darwin') || v.includes('os x') || v.includes('osx') || v.includes('apple') || v.includes('mac')) return 'macOS';
  if(v.includes('win')) return 'Windows';
  if(v.includes('linux')) return 'Linux';
  return String(os).charAt(0).toUpperCase() + String(os).slice(1);
}

const ALERT_LIMITS = { cpu: 75, mem: 80, hdd: 85, swap: 80, loss: 30 };
const LOSS_LABELS = ['联通丢包','电信丢包','移动丢包'];
const snapshotMetrics = new WeakMap();
function alertLevel(kind, value){
  if(!hasReading(value)) return '';
  if(value >= (kind === 'loss' ? 40 : 90)) return 'critical';
  return value >= ALERT_LIMITS[kind] ? 'warning' : '';
}
function percentUsed(used, total){
  return hasReading(used) && hasReading(total) && total > 0 ? used / total * 100 : null;
}
function monthlyBytes(reported, counter, baseline){
  if(hasReading(reported)) return reported;
  if(!hasReading(counter)) return null;
  return Math.max(0, counter - num(baseline));
}

function metrics(s){
  const cached = snapshotMetrics.get(s);
  if(cached) return cached;
  const online = !!(s.online4 || s.online6);
  const memPct = online ? percentUsed(s.memory_used, s.memory_total) : null;
  const hddPct = online ? percentUsed(s.hdd_used, s.hdd_total) : null;
  const monthIn = monthlyBytes(s.month_network_in, s.network_in, s.last_network_in);
  const monthOut = monthlyBytes(s.month_network_out, s.network_out, s.last_network_out);
  const traffic = monthIn === null && monthOut === null ? null : (monthIn ?? 0) + (monthOut ?? 0);
  const losses = [s.ping_10010, s.ping_189, s.ping_10086].map(v => online && hasReading(v) ? Math.min(v, 100) : null);
  const measuredLosses = losses.filter(v => v !== null);
  const loss = measuredLosses.length ? Math.max(...measuredLosses) : null;
  const blocked = losses.every(p => p === 100);
  const reasons = { warning: [], critical: [] };
  function check(kind, label, value){
    const level = alertLevel(kind, value);
    if(level) reasons[level].push(label + percentLabel(value));
  }
  if(online){
    check('cpu', 'CPU', s.cpu);
    check('mem', '内存', memPct);
    check('hdd', '磁盘', hddPct);
    if(blocked) reasons.critical.push('三网丢包100%');
    else losses.forEach((v, i) => check('loss', LOSS_LABELS[i], v));
  }
  const rowLevel = reasons.critical.length ? 'critical' : reasons.warning.length ? 'warning' : '';
  const result = { online, memPct, hddPct, monthIn, monthOut, traffic, losses, loss, blocked, alert: !!rowLevel, rowLevel, reasons: reasons[rowLevel] || [] };
  snapshotMetrics.set(s, result);
  return result;
}

let nextStatsRequest = 0;
let lastStatsResponse = 0;
function snapshotNodeKey(server, occurrences){
  const identity = server.node_id ? 'node:' + server.node_id
    : 'labels:' + JSON.stringify([server.name, server.type, server.host, server.location]);
  const count = occurrences.get(identity) || 0;
  occurrences.set(identity, count + 1);
  return identity + '#' + count;
}

async function fetchData(){
  const request = ++nextStatsRequest;
  try{
    const res = await fetch('json/stats.json?_=' + Date.now(), { cache: 'no-store' });
    if(!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if(request < lastStatsResponse) return;
    lastStatsResponse = request;
    if(data.reload){
      const hasSnapshot = Array.isArray(data.servers);
      if(S.activeTab === 'monitors'){
        // A reload notice alone cannot replace the current service data.
        if(!hasSnapshot) return;
      }else if(!(S.openDetailKey && hasSnapshot) && !shouldSuppressStatsReload()){
        location.reload();
        return;
      }
    }
    S.updated = Number(data.updated || 0);
    const occurrences = new Map();
    const previousKeys = new Set(S.servers.map(server => server._key));
    S.servers = (data.servers || []).map(server => {
      // Servers may retain numeric placeholders for older API consumers.
      if(Array.isArray(server.missing_metrics)){
        for(const field of server.missing_metrics) delete server[field];
      }
      const key = snapshotNodeKey(server, occurrences);
      previousKeys.delete(key);
      server._key = key;
      if(!S.hist[key]) S.hist[key] = { cu: [], ct: [], cm: [] };
      if(!S.loadHist[key]) S.loadHist[key] = { l1: [], l5: [], l15: [] };
      const live = server.online4 || server.online6 ? server : {};
      pushHistory(S.hist[key].cu, live.ping_10010 >= 100 ? null : live.time_10010);
      pushHistory(S.hist[key].ct, live.ping_189 >= 100 ? null : live.time_189);
      pushHistory(S.hist[key].cm, live.ping_10086 >= 100 ? null : live.time_10086);
      pushHistory(S.loadHist[key].l1, live.load_1);
      pushHistory(S.loadHist[key].l5, live.load_5);
      pushHistory(S.loadHist[key].l15, live.load_15);
      return server;
    });
    for(const key of previousKeys){
      delete S.hist[key];
      delete S.loadHist[key];
    }
    S.ssl = data.sslcerts || [];
    S.monitorTargets = Array.isArray(data.monitor_targets) ? data.monitor_targets : [];
    render();
  }catch(err){
    if(request < lastStatsResponse) return;
    lastStatsResponse = request;
    const notice = $('notice');
    notice.style.display = 'flex';
    notice.textContent = '数据获取失败: ' + err.message;
  }
}
function shouldSuppressStatsReload(){
  return S.admin.saving || S.activeTab === 'config' || Date.now() < S.suppressStatsReloadUntil || hasConfigDraft();
}
function hasConfigDraft(){
  return Array.from($('configFields').querySelectorAll('input, textarea')).some(field =>
    field.type === 'checkbox' ? field.checked !== field.defaultChecked : field.validity.badInput || field.value !== field.defaultValue);
}
function pushHistory(arr, value){
  arr.push(Number.isFinite(value) && value >= 0 ? value : null);
  if(arr.length > 120) arr.splice(0, arr.length - 120);
}

function visibleServers(){
  const q = S.filters.query.trim().toLowerCase();
  const queryRegion = q && window.serviceGeo.regionCode(q);
  const rows = S.servers.filter(server => {
    const m = metrics(server);
    if(S.filters.status === 'online' && !m.online) return false;
    if(S.filters.status === 'offline' && m.online) return false;
    if(S.filters.status === 'alert' && !m.alert) return false;
    const os = osLabel(server.os);
    if(S.filters.os !== 'all' && os !== S.filters.os) return false;
    if(!q) return true;
    const [regionId, regionName] = window.serviceGeo.region(server.location);
    return regionId === queryRegion || [server.name, server.type, server.host, server.location, regionName, os]
      .some(v => String(v || '').toLowerCase().includes(q));
  });
  const dir = S.filters.dir === 'asc' ? 1 : -1;
  if(S.filters.sort === 'config') return dir === 1 ? rows : rows.reverse();
  const value = server => {
    const m = metrics(server);
    switch(S.filters.sort){
      case 'name': case 'type': case 'location': return String(server[S.filters.sort] || '');
      case 'status': return Number(m.online);
      case 'load': return m.online && hasReading(server.load_1) ? server.load_1 : null;
      case 'cpu': return m.online && hasReading(server.cpu) ? server.cpu : null;
      case 'memory': return m.memPct;
      case 'hdd': return m.hddPct;
      case 'traffic': return m.traffic;
      case 'loss': return m.loss;
    }
  };
  rows.sort((a, b) => {
    const va = value(a), vb = value(b);
    if(va === null || vb === null) return Number(va === null) - Number(vb === null);
    if(typeof va === 'string') return va.localeCompare(vb, 'zh-CN') * dir;
    return (va - vb) * dir;
  });
  return rows;
}

function render(){
  $('notice').style.display = 'none';
  renderOverview();
  renderActivePanel();
  updateTime();
  if(S.openDetailKey) refreshDetail();
}

function renderActivePanel(){
  if(S.activeTab === 'servers') return renderServersView();
  normalizeServersToolbarState();
  if(S.activeTab === 'monitors') window.serviceMapPage.update(S.servers, S.monitorTargets);
  else if(S.activeTab === 'ssl') renderSSLView();
}

function renderServersView(){
  const focusedKey = document.activeElement.closest('button.node-name')?.closest('[data-key]')?.dataset.key;
  const compact = isCompactLayout();
  normalizeServersToolbarState();
  renderOsOptions();
  syncMobileFilterSummary();
  if(compact){
    clearHTML('serversBody');
    renderServersCards();
  }else{
    clearHTML('serversCards');
    renderServers();
  }
  if(focusedKey) focusServerNode(focusedKey, true);
}

function renderSSLView(){
  const compact = isCompactLayout();
  clearHTML(compact ? 'sslBody' : 'sslCards');
  renderCertificates(compact);
}

const scheduleServersRender = debounce(() => {
  if(S.activeTab === 'servers') renderServersView();
}, 160);
function renderServersViewNow(){
  scheduleServersRender.cancel();
  if(S.activeTab === 'servers') renderServersView();
}

function renderOverview(){
  const total = S.servers.length;
  let monthDown = 0, monthUp = 0, offline = 0, blocked = 0, abnormal = 0;
  for(const s of S.servers){
    const m = metrics(s);
    monthDown += m.monthIn ?? 0;
    monthUp += m.monthOut ?? 0;
    if(!m.online) offline++;
    else if(m.blocked) blocked++;
    else if(m.alert) abnormal++;
  }
  const alerts = offline + blocked + abnormal;
  const sslWarn = S.ssl.filter(c => sslStatus(c).cls !== 'ok').length;
  $('overviewCards').innerHTML = [
    card('在线主机', `${total - offline}/${total}`, '当前在线节点', offline ? 'warn' : 'ok'),
    card('证书风险', sslWarn, sslWarn ? '异常、临期或待检测' : '证书正常', sslWarn ? 'warn' : 'ok'),
    card('本月上行', humanMinMBFromB(monthUp), '上传累计', 'traffic-up'),
    card('本月下行', humanMinMBFromB(monthDown), '下载累计', 'traffic-down'),
    card('活跃告警', alerts, `离线 ${offline} / 异常 ${abnormal} / 被墙 ${blocked}`, offline || blocked ? 'err' : abnormal ? 'warn' : 'ok')
  ].join('');
}
function card(label, value, hint, cls){ return `<div class="overview-card ${cls}"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span><span class="hint">${esc(hint)}</span></div>`; }

function normalizeServersToolbarState(){
  const filtered = S.filters.query.trim() || S.filters.status !== 'all' || S.filters.os !== 'all';
  const show = S.activeTab === 'servers' && (S.servers.length > 10 || filtered);
  $('serversToolbar').style.display = show ? '' : 'none';
}

function renderOsOptions(){
  const select = $('osFilter');
  const labels = [...new Set(S.servers.map(s => osLabel(s.os)).filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
  const signature = labels.join('\u001f');
  const current = labels.includes(S.filters.os) ? S.filters.os : 'all';
  if(document.activeElement === select) return;
  if(S.osOptionsSignature !== signature){
    select.innerHTML = '<option value="all">全部系统</option>' + labels.map(label => `<option value="${esc(label)}">${esc(label)}</option>`).join('');
    S.osOptionsSignature = signature;
  }
  if(select.value !== current) select.value = current;
  S.filters.os = select.value;
}

function protoPill(s){
  const online = s.online4 || s.online6;
  const proto = online ? (s.online4 && s.online6 ? '双栈' : (s.online4 ? 'IPv4' : 'IPv6')) : '离线';
  return `<span class="pill ${online ? 'on' : 'off'}">${proto}</span>`;
}
function protoSignal(s){
  const v4 = !!s.online4, v6 = !!s.online6;
  const state = v4 && v6 ? 'dual' : v4 ? 'ipv4' : v6 ? 'ipv6' : 'offline';
  const label = { offline: '离线', dual: '双栈在线', ipv4: 'IPv4 在线', ipv6: 'IPv6 在线' }[state];
  return `<span class="proto-signal" data-state="${state}" data-v4="${v4 ? 1 : 0}" data-v6="${v6 ? 1 : 0}" aria-label="${esc(label)}"><i class="v4"></i><i class="v6"></i></span>`;
}
const NODE_STATUS_LABELS = { offline: '离线', warning: '在线告警', critical: '在线严重' };
function nodeStatusIcon(state, decorative = false){
  if(!state) return '';
  const label = NODE_STATUS_LABELS[state];
  const shape = state === 'offline'
    ? '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>'
    : '<path d="M10.3 4.1a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3z"/><path d="M12 9v4.5m0 3.3v.1"/>';
  const accessibility = decorative ? 'aria-hidden="true"' : `role="img" aria-label="${label}"`;
  return `<svg class="node-state-icon" data-state="${state}" ${accessibility} viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${decorative ? '' : `<title>${label}</title>`}${shape}</svg>`;
}
function nodeIdentityHTML(s, m){
  const name = esc(s.name || '-');
  const marker = nodeStatusIcon(m.online ? m.rowLevel : 'offline');
  const label = m.online
    ? `<button class="node-name" type="button" tabindex="0" dir="auto" title="${name}" aria-haspopup="dialog">${name}</button>`
    : `<bdi class="node-name" title="${name}">${name}</bdi>`;
  return `<span class="node-identity">${label}${marker}</span>`;
}
function detailNodeStatusHTML(m){
  const state = m.online ? m.rowLevel : 'offline';
  if(!state) return '';
  const reasons = m.online ? m.reasons : [NODE_STATUS_LABELS.offline];
  const badges = reasons.map(reason =>
    `<span class="node-status" data-state="${state}">${nodeStatusIcon(state, true)}${esc(reason)}</span>`
  ).join('');
  return m.online ? `<span class="node-alert" role="group" aria-label="${NODE_STATUS_LABELS[state]}">${badges}</span>` : badges;
}
const VIRT_PALETTE = ['#06b6d4','#8b5cf6','#10b981','#f59e0b','#3b82f6','#14b8a6','#6366f1','#a855f7','#22c55e','#eab308'];
function stableHash(value){
  let hash = 2166136261;
  const text = String(value || '').trim().toLowerCase();
  for(let i = 0; i < text.length; i++){
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function virtColor(type){
  const key = String(type || 'unknown').trim().toLowerCase() || 'unknown';
  return VIRT_PALETTE[stableHash(key) % VIRT_PALETTE.length];
}
function virtPill(type){
  const raw = String(type ?? '').trim();
  const text = raw || '-';
  return `<span class="virt-pill" style="--virt:${virtColor(raw)}" title="虚拟化：${esc(text)}">${esc(text)}</span>`;
}
function trafficCaps(m, small){
  const heavy = m.traffic >= 1000 * 1000 * 1000 * 1000;
  return `<span class="caps-traffic ${heavy ? 'heavy' : 'normal'}${small ? ' sm' : ''}" title="本月下行 | 上行"><span class="half in">${humanMinMBFromB(m.monthIn)}</span><span class="half out">${humanMinMBFromB(m.monthOut)}</span></span>`;
}
function loadCellHTML(s){
  const load = hasReading(s.load_1) ? s.load_1.toFixed(2) : '—';
  const cores = cpuCoreLabel(s);
  if(!cores) return esc(load);
  return `<span class="load-with-cores" title="负载 ${esc(load)} / CPU ${esc(cores)}"><span class="load-value">${esc(load)}</span><span class="load-core-bubble">${esc(cores)}</span></span>`;
}
function gaugeHTML(type, value, partial = false){
  if(!hasReading(value)) return '—';
  const pct = clamp(value, 0, 100);
  const level = alertLevel(type, pct);
  const warnAttr = level === 'critical' ? 'data-bad' : level === 'warning' ? 'data-warn' : '';
  const label = type === 'cpu' ? 'CPU' : type === 'mem' ? '内存' : '硬盘';
  return `<div class="gauge-half" data-type="${type}" ${warnAttr} style="--p:${(pct / 100).toFixed(3)}" title="${label}${partial ? '（仅含已采集磁盘）' : ''} ${pct.toFixed(0)}%">
    <svg viewBox="0 0 100 50" preserveAspectRatio="xMidYMid meet" aria-hidden="true"><path class="track" d="M10 50 A40 40 0 0 1 90 50" /><path class="arc" d="M10 50 A40 40 0 0 1 90 50" /></svg>
    <span>${partial ? '部分 ' : ''}${pct.toFixed(0)}%</span>
  </div>`;
}
function resourceMeter(label, value, pct, kind){
  const safePct = clamp(num(pct), 0, 100);
  const severity = alertLevel(kind, pct);
  const level = !hasReading(pct) ? 'unknown' : severity === 'critical' ? 'bad' : severity === 'warning' ? 'warn' : 'ok';
  return `<div class="resource-meter" data-kind="${esc(kind)}" data-level="${level}" style="--p:${safePct.toFixed(1)}%">
    <div class="resource-meter-head"><span>${esc(label)}</span><strong>${esc(value)}</strong></div>
    <div class="resource-track"><i></i></div>
  </div>`;
}
function detailResourceHTML(s, m){
  const swapPct = percentUsed(s.swap_used, s.swap_total);
  return `
    ${resourceMeter('CPU', percentLabel(s.cpu), s.cpu, 'cpu')}
    ${resourceMeter('内存', `${humanMinMBFromKiB(s.memory_used)} / ${humanMinMBFromKiB(s.memory_total)}`, m.memPct, 'mem')}
    ${resourceMeter('虚存', `${humanMinMBFromKiB(s.swap_used)} / ${humanMinMBFromKiB(s.swap_total)}`, swapPct, 'swap')}
    ${resourceMeter(s.hdd_incomplete ? '硬盘（仅含已采集磁盘）' : '硬盘', `${humanMinMBFromMiB(s.hdd_used)} / ${humanMinMBFromMiB(s.hdd_total)}`, m.hddPct, 'hdd')}
    <div class="resource-mini"><span>IO</span><strong>读 ${humanBytes(s.io_read)} / 写 ${humanBytes(s.io_write)}</strong></div>`;
}
function chartLegend(series){
  return `<div class="chart-legend">${series.map(item => `<span><i style="background:${esc(item.color)}"></i>${esc(item.label)}</span>`).join('')}</div>`;
}
function buckets(losses){
  return `<div class="buckets" title="联通 / 电信 / 移动">${losses.map(v => {
    if(v === null) return '<div class="bucket" data-lv="unknown"><label>—</label></div>';
    const severity = alertLevel('loss', v);
    const level = severity === 'critical' ? 'bad' : severity === 'warning' ? 'warn' : 'ok';
    return `<div class="bucket" data-lv="${level}"><span style="--h:${v}%"></span><label>${percentLabel(v)}</label></div>`;
  }).join('')}</div>`;
}
function networkRate(s){
  if(!hasReading(s.network_rx) && !hasReading(s.network_tx)) return '—';
  return humanMinKBFromB(s.network_rx) + ' | ' + humanMinKBFromB(s.network_tx);
}

function serverRowSignature(s, m){
  const text = [
    m.online ? 1 : 0, m.rowLevel, s.online4, s.online6, s.os,
    s.name, s.type, s.location, s.uptime, s.load_1, cpuCores(s),
    s.network_rx, s.network_tx, s.network_in, s.network_out, m.monthIn, m.monthOut,
    s.cpu, s.memory_used, s.memory_total, s.hdd_used, s.hdd_total, s.hdd_incomplete,
    s.ping_10010, s.ping_189, s.ping_10086
  ].map(v => String(v ?? '')).join('\u001f');
  return `${stableHash(text).toString(36)}:${text.length}`;
}

function serverRowHTML(s, m, signature){
  const live = m.online ? s : {};
  const netTotal = `${humanMinMBFromB(s.network_in)} | ${humanMinMBFromB(s.network_out)}`;
  return `<tr data-key="${esc(s._key)}" data-online="${m.online ? 1 : 0}" data-sig="${esc(signature)}" class="row-server${osClass(s.os)}" style="cursor:${m.online ? 'pointer' : 'default'};">
    <td>${protoSignal(s)}</td>
    <td>${trafficCaps(m)}</td>
    <td>${nodeIdentityHTML(s, m)}</td>
    <td>${virtPill(s.type)}</td>
    <td>${esc(s.location || '-')}</td>
    <td>${esc(live.uptime || '—')}</td>
    <td>${loadCellHTML(live)}</td>
    <td>${networkRate(live)}</td>
    <td>${netTotal}</td>
    <td>${gaugeHTML('cpu', live.cpu)}</td>
    <td>${gaugeHTML('mem', m.memPct)}</td>
    <td>${gaugeHTML('hdd', m.hddPct, s.hdd_incomplete)}</td>
    <td>${buckets(m.losses)}</td>
  </tr>`;
}

// Keep the live name button and its ancestors mounted between pointerdown
// and click. Replace changed metric cells without disturbing that path.
function updateServerElement(current, next){
  for(const attr of Array.from(current.attributes)){
    if(!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
  }
  for(const attr of next.attributes){
    if(current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
  }
  const before = Array.from(current.childNodes), after = Array.from(next.childNodes);
  after.forEach((child, i) => {
    const old = before[i];
    if(!old) current.appendChild(child);
    else if(!old.isEqualNode(child)){
      if(old.nodeType === Node.ELEMENT_NODE && old.nodeName === child.nodeName &&
         (old.matches('button.node-name') || old.querySelector('button.node-name'))){
        updateServerElement(old, child);
      }else old.replaceWith(child);
    }
  });
  before.slice(after.length).forEach(child => child.remove());
}

function renderServerItems(container, template, empty){
  const rows = visibleServers();
  if(!rows.length){
    if(!container.firstElementChild || container.firstElementChild.hasAttribute('data-key')) container.innerHTML = empty;
    return;
  }
  const existing = new Map();
  const desired = new Set(rows.map(s => s._key));
  for(const item of Array.from(container.children)){
    if(desired.has(item.dataset.key)) existing.set(item.dataset.key, item);
    else item.remove();
  }
  rows.forEach((s, index) => {
    const m = metrics(s);
    const signature = serverRowSignature(s, m);
    let item = existing.get(s._key);
    if(!item || item.dataset.sig !== signature){
      const next = htmlElement(template(s, m, signature));
      if(item) updateServerElement(item, next);
      else item = next;
    }
    const at = container.children[index];
    if(item !== at) container.insertBefore(item, at || null);
  });
}

function renderServers(){
  document.querySelectorAll('#serversTable th[data-sort]').forEach(th => {
    th.classList.toggle('sorted-asc', th.dataset.sort === S.filters.sort && S.filters.dir === 'asc');
    th.classList.toggle('sorted-desc', th.dataset.sort === S.filters.sort && S.filters.dir === 'desc');
  });
  renderServerItems($('serversBody'), serverRowHTML,
    '<tr class="empty-row"><td colspan="13" class="muted" style="text-align:center;padding:1rem;">无数据</td></tr>');
}

function renderServersCards(){
  renderServerItems($('serversCards'), (s, m, signature) => {
    const live = m.online ? s : {};
    const spec = serverSpecLabel(s);
    return `<div class="card${m.online ? '' : ' offline'}${osClass(s.os)}" data-key="${esc(s._key)}" data-sig="${esc(signature)}" data-online="${m.online ? 1 : 0}">
      <div class="card-header"><div class="card-title">${nodeIdentityHTML(s, m)}${spec ? `<span class="card-spec-chip" title="CPU 核心 / 总内存">${esc(spec)}</span>` : ''} <span class="tag">${esc(s.location || '-')}</span></div>${m.online ? protoPill(s) : ''}</div>
      <div class="kvlist">
        <div><span class="key">负载</span><span>${hasReading(live.load_1) ? live.load_1.toFixed(2) : '—'}</span></div>
        <div><span class="key">在线</span><span>${esc(live.uptime || '—')}</span></div>
        <div><span class="key">月流量 ↓|↑</span><span>${trafficCaps(m, true)}</span></div>
        ${m.online ? '' : `<div><span class="key">总流量 ↓|↑</span><span>${humanMinMBFromB(s.network_in)} | ${humanMinMBFromB(s.network_out)}</span></div>`}
        <div><span class="key">网络 ↓|↑</span><span>${networkRate(live)}</span></div>
        <div><span class="key">CPU</span><span>${percentLabel(live.cpu)}</span></div>
        <div><span class="key">内存</span><span>${percentLabel(m.memPct)}</span></div>
      </div>
      ${buckets(m.losses)}
    </div>`;
  }, '<div class="empty-state">无数据</div>');
}

function monitorReadings(server){
  if(Array.isArray(server.monitor_results)) return server.monitor_results;
  if(typeof server.custom !== 'string' || !server.custom.trim()) return [];
  const readings = [];
  let prefix = '';
  for(const part of server.custom.split(';')){
    const sep = part.lastIndexOf('=');
    if(sep < 0){
      // Older agents wrote names verbatim, including semicolons.
      prefix += part + ';';
      continue;
    }
    const name = (prefix + part.slice(0, sep)).trim();
    prefix = '';
    if(name) readings.push([name, part.slice(sep + 1).trim()]);
  }
  return readings;
}
function monitorResult(value){
  if(value === 'pending') return { ms: null, label: '待探测' };
  if(value === 'failed') return { ms: null, label: '连接失败' };
  if(value === '0ms') return { ms: 0, label: '<1ms' };
  const ms = parseInt(value, 10);
  if(!Number.isFinite(ms)) return null;
  // Legacy zero can mean either a failed connection or a submillisecond one.
  return ms > 0 ? { ms, label: ms + 'ms' } : { ms: null, label: '状态未知' };
}
function sslStatus(c){
  if(c.error) return { cls: 'err', status: '检测失败' };
  if(!c.expire_ts) return { cls: 'warn', status: '待检测' };
  if(c.mismatch) return { cls: 'err', status: '域名不匹配' };
  if(Number(c.expire_ts) <= (S.updated || Date.now() / 1000)) return { cls: 'err', status: '已过期' };
  if(c.expire_days <= 7) return { cls: 'warn', status: '将到期' };
  return { cls: 'ok', status: '正常' };
}
const CERT_ISSUER_BRANDS = [
  [/^Google Trust Services(?: LLC)?$/i, 'Google'],
  [/^ZeroSSL(?:\s|$)/i, 'ZeroSSL'],
  [/^TrustAsia(?:\s|$)/i, 'TrustAsia'],
  [/^Let['’]s Encrypt(?:\s|$)/i, "Let's Encrypt"]
];
function certIssuerHTML(c){
  const issuer = c.issuer || c.issuer_cn;
  if(c.error || !c.expire_ts || !issuer) return '<span class="cert-issuer">—</span>';
  const brand = CERT_ISSUER_BRANDS.find(([pattern]) => pattern.test(issuer));
  return `<span class="cert-issuer">${esc(brand ? brand[1] : issuer)}</span>`;
}
function certificateExpiryUTC(timestamp){
  return new Date(timestamp * 1000).toISOString().slice(0, 19).replace('T', ' ');
}
// Patch display-only markup without detaching text that a reader is selecting.
function patchDisplayNode(current, next){
  if(current.isEqualNode(next)) return;
  if(current.nodeName !== next.nodeName){
    current.replaceWith(next);
    return;
  }
  if(current.nodeType === Node.TEXT_NODE){
    current.data = next.data;
    return;
  }
  for(const attr of [...current.attributes]){
    if(!next.hasAttribute(attr.name)) current.removeAttribute(attr.name);
  }
  for(const attr of next.attributes){
    if(current.getAttribute(attr.name) !== attr.value) current.setAttribute(attr.name, attr.value);
  }
  const children = [...current.childNodes];
  const incoming = [...next.childNodes];
  incoming.forEach((child, i) => {
    if(children[i]) patchDisplayNode(children[i], child);
    else current.append(child);
  });
  children.slice(incoming.length).forEach(child => child.remove());
}

function updateDisplayRows(container, incoming){
  // Buckets preserve occurrences even when a legacy snapshot repeats a certificate.
  const existing = new Map();
  for(const row of container.children){
    const key = row.dataset.key;
    if(!existing.has(key)) existing.set(key, []);
    existing.get(key).push(row);
  }
  const rows = incoming.map(next => {
    const current = existing.get(next.dataset.key)?.shift();
    if(!current) return next;
    patchDisplayNode(current, next);
    return current;
  });
  for(const unused of existing.values()) unused.forEach(row => row.remove());

  // Moving a row with insertBefore collapses selections inside it. Keep their
  // text endpoints across a genuine reorder, including live latency sorting.
  const selection = window.getSelection();
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  const selecting = !selection.isCollapsed && (container.contains(anchorNode) || container.contains(focusNode));
  rows.forEach((row, index) => {
    const at = container.children[index] || null;
    if(row !== at) container.insertBefore(row, at);
  });
  if(selecting && anchorNode.isConnected && focusNode.isConnected &&
      (selection.anchorNode !== anchorNode || selection.focusNode !== focusNode ||
       selection.anchorOffset !== anchorOffset || selection.focusOffset !== focusOffset)){
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
}

function certificateHTML(c, compact){
  const { cls, status } = sslStatus(c);
  const hasExpiry = !c.error && !!c.expire_ts;
  const dt = hasExpiry ? certificateExpiryUTC(c.expire_ts) : '-';
  const alertClass = cls === 'err' ? 'alert-critical' : cls === 'warn' ? 'alert-warning' : '';
  if(compact){
    return `<div class="card${alertClass ? ' ' + alertClass : ''}"><div class="card-header"><div class="card-title">${esc(c.name || '-')}</div><span class="badge ${cls}" title="${esc(c.error || '')}">${status}</span></div><div class="kvlist"><div><span class="key">域名</span><span>${esc(String(c.domain || '').replace(/^https?:\/\//,''))}</span><span class="cert-issuer-line"><span class="cert-issuer-label">签发机构</span> ${certIssuerHTML(c)}</span></div><div><span class="key">端口</span><span>${esc(c.port || 443)}</span></div><div><span class="key">剩余</span><span>${hasExpiry ? `${esc(c.expire_days)} 天` : '-'}</span></div><div><span class="key">到期（UTC）</span><span>${dt}</span></div></div></div>`;
  }
  return `<tr class="${alertClass}"><td>${esc(c.name || '-')}</td><td>${esc(String(c.domain || '').replace(/^https?:\/\//,''))}</td><td>${certIssuerHTML(c)}</td><td>${esc(c.port || 443)}</td><td><span class="badge ${cls}">${esc(hasExpiry ? c.expire_days : '-')}</span></td><td>${dt}</td><td><span class="badge ${cls}" title="${esc(c.error || '')}">${status}</span></td></tr>`;
}

const certificateViews = new WeakMap();
function renderCertificates(compact){
  const container = $(compact ? 'sslCards' : 'sslBody');
  const entries = S.ssl.map(c => ({
    key: JSON.stringify([c.name, c.domain, c.port || 443]),
    html: certificateHTML(c, compact)
  }));
  const previous = certificateViews.get(container);
  if(container.firstChild && previous && entries.length === previous.length &&
      entries.every((entry, i) => entry.key === previous[i].key && entry.html === previous[i].html)) return;
  const rows = entries.map(({key, html}) => {
    const row = htmlElement(html);
    row.dataset.key = key;
    return row;
  });
  if(!rows.length) rows.push(htmlElement(compact ? '<div class="empty-state">无证书数据</div>'
    : '<tr><td colspan="7" class="muted" style="text-align:center;padding:1rem;">无证书数据</td></tr>'));
  updateDisplayRows(container, rows);
  certificateViews.set(container, entries);
}

function detailTrafficPeriod(s){
  // Each direction retains its last measured period when a node stops reporting.
  const periodDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '未提供';
  const down = periodDate(s.traffic_period_in), up = periodDate(s.traffic_period_out);
  const row = (label, value) => `<div class="kv"><span>${label}</span><span class="mono">${esc(value)}</span></div>`;
  if(down === up) return row('最近账期起算日', down);
  return row('下行最近账期起算日', down) + row('上行最近账期起算日', up);
}

function openDetail(key){
  S.openDetailKey = key;
  $('detailModal').showModal();
  refreshDetail();
  $('detailClose').focus();
}
function focusServerNode(key, preventScroll = false){
  const list = $(isCompactLayout() ? 'serversCards' : 'serversBody');
  const target = list.querySelector(`[data-key="${CSS.escape(key)}"] button.node-name`)
    || list.querySelector('button.node-name')
    || document.querySelector('#navTabs [data-tab="servers"]');
  target.focus({preventScroll});
}
function findServer(key){ return S.servers.find(s => s._key === key); }
function refreshDetail(){
  const s = findServer(S.openDetailKey);
  if(!s){ closeDetail(); return; }
  const m = metrics(s);
  const live = m.online ? s : {};
  const title = $('detailTitle');
  const spec = serverSpecLabel(s);
  const cpuModel = cpuModelLabel(s);
  const shortModel = shortCpuModel(cpuModel);
  title.innerHTML = `${esc(s.name || '-')} 详情${s.os ? `<span class="os-chip${osClass(s.os)}">${esc(osLabel(s.os))}</span>` : ''}${spec ? `<span class="spec-chip" title="CPU 核心 / 总内存">${esc(spec)}</span>` : ''}${cpuModel ? `<span class="cpu-model-chip" title="${esc(cpuModel)}">${esc(shortModel)}</span>` : ''}${detailNodeStatusHTML(m)}`;
  const modalBox = document.querySelector('#detailModal .modal-box');
  if(modalBox){
    modalBox.classList.toggle('alert-critical', m.rowLevel === 'critical');
    modalBox.classList.toggle('alert-warning', m.rowLevel === 'warning');
  }
  const loadSeries = [
    { data: S.loadHist[s._key]?.l1 || [], color:'#8b5cf6', label:'load1' },
    { data: S.loadHist[s._key]?.l5 || [], color:'#10b981', label:'load5' },
    { data: S.loadHist[s._key]?.l15 || [], color:'#f59e0b', label:'load15' }
  ];
  const latencySeries = [
    { data: S.hist[s._key]?.cu || [], color:'#3b82f6', label:'联通' },
    { data: S.hist[s._key]?.ct || [], color:'#10b981', label:'电信' },
    { data: S.hist[s._key]?.cm || [], color:'#f59e0b', label:'移动' }
  ];
  $('detailContent').innerHTML = `
    <div class="detail-grid">
      <section class="detail-section"><h4>身份</h4>
        <div class="kv"><span>节点 / 位置</span><span class="mono">${esc(s.name || '-')} / ${esc(s.location || '-')}</span></div>
        <div class="kv"><span>虚拟化 / 主机</span><span class="mono">${esc(s.type || '-')} / ${esc(s.host || '-')}</span></div>
        <div class="kv"><span>协议 / 在线</span><span class="detail-inline">${protoPill(s)}<span class="mono">${esc(live.uptime || '—')}</span></span></div>
      </section>
      <section class="detail-section resource-section"><h4>资源</h4>
        ${detailResourceHTML(live, m)}
      </section>
      <section class="detail-section"><h4>网络</h4>
        <div class="kv"><span>当前 ↓|↑</span><span class="mono">${networkRate(live)}</span></div>
        <div class="kv"><span>总流量 ↓|↑</span><span class="mono">${humanMinMBFromB(s.network_in)} | ${humanMinMBFromB(s.network_out)}</span></div>
        <div class="kv"><span>本月 ↓|↑</span><span>${trafficCaps(m, true)}</span></div>
        ${detailTrafficPeriod(s)}
        ${s.traffic_needs_review === true ? '<div class="kv" role="note"><span class="node-status" data-state="warning">待核对</span><span>本期流量可能漏计或重复，计费前请核对出口记录。</span></div>' : ''}
      </section>
      <section class="detail-section"><h4>连接</h4>
        <div class="kv"><span>TCP / UDP</span><span class="mono">${hasReading(live.tcp_count) ? live.tcp_count : '—'} / ${hasReading(live.udp_count) ? live.udp_count : '—'}</span></div>
        <div class="kv"><span>进程 / 线程</span><span class="mono">${hasReading(live.process_count) ? live.process_count : '—'} / ${hasReading(live.thread_count) ? live.thread_count : '—'}</span></div>
        <div class="kv"><span>联通|电信|移动</span><span class="mono">${m.losses.map(percentLabel).join('|')}</span></div>
      </section>
    </div>
    <section class="detail-section chart-section"><div class="chart-head"><h4>负载趋势</h4>${chartLegend(loadSeries)}</div><canvas id="loadChart" class="detail-chart" height="130"></canvas></section>
    <section class="detail-section chart-section"><div class="chart-head"><h4>三网延迟</h4>${chartLegend(latencySeries)}</div><canvas id="latChart" class="detail-chart" height="150"></canvas></section>`;
  drawLineChart('loadChart', loadSeries, '暂无负载数据');
  drawLineChart('latChart', latencySeries, '暂无延迟数据', 'ms');
}
function closeDetail(){
  const key = S.openDetailKey;
  $('detailModal').close();
  S.openDetailKey = null;
  if(key) focusServerNode(key);
}

function drawLineChart(id, series, emptyText, unit = ''){
  const canvas = $(id);
  if(!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.clientWidth || canvas.width;
  const H = canvas.height;
  canvas.width = W;
  const all = series.flatMap(s => s.data).filter(v => Number.isFinite(v));
  if(all.length < 2){
    ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--text-dim') || '#7a899d';
    ctx.font = '12px system-ui';
    ctx.fillText(emptyText, Math.max(12, W / 2 - 42), H / 2);
    return;
  }
  const padL = unit ? 50 : 42, padR = 10, padT = 12, padB = 20;
  let min = Math.min(0, ...all), max = Math.max(...all);
  if(max - min < 1) max = min + 1;
  const range = max - min;
  const n = Math.max(...series.map(s => s.data.length));
  const xStep = (W - padL - padR) / Math.max(1, n - 1);
  const light = document.body.classList.contains('light');
  const axis = light ? 'rgba(0,0,0,.22)' : 'rgba(255,255,255,.18)';
  const grid = light ? 'rgba(0,0,0,.08)' : 'rgba(255,255,255,.10)';
  const text = light ? 'rgba(30,41,59,.7)' : 'rgba(226,232,240,.82)';
  ctx.strokeStyle = axis; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(padL,padT); ctx.lineTo(padL,H-padB); ctx.lineTo(W-padR,H-padB); ctx.stroke();
  ctx.fillStyle = text; ctx.font = '10px system-ui';
  for(let i=0;i<=4;i++){
    const y = padT + (H-padT-padB) * i / 4;
    const val = max - range * i / 4;
    ctx.fillText(val.toFixed(max < 10 ? 1 : 0) + unit, 4, y + 3);
    ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(padL,y); ctx.lineTo(W-padR,y); ctx.stroke();
  }
  series.forEach(item => {
    if(item.data.length < 2) return;
    ctx.strokeStyle = item.color; ctx.lineWidth = 1.7; ctx.beginPath();
    item.data.forEach((v, i) => {
      if(!Number.isFinite(v)) return;
      const x = padL + xStep * i;
      const y = padT + (H-padT-padB) * (1 - (v - min) / range);
      if(i === 0 || !Number.isFinite(item.data[i-1])) ctx.moveTo(x,y); else ctx.lineTo(x,y);
    });
    ctx.stroke();
  });
}

function updateTime(){
  const last = $('lastUpdate');
  if(last) last.textContent = '最后更新: ' + humanAgo(S.updated);
}

function bindTabs(){
  const scrollPositions = new Map();
  $('navTabs').addEventListener('click', e => {
    if(e.target.tagName !== 'BUTTON') return;
    const tab = e.target.dataset.tab;
    const changingTab = tab !== S.activeTab;
    if(changingTab) scrollPositions.set(S.activeTab, window.scrollY);
    S.activeTab = tab;
    scheduleServersRender.cancel();
    document.querySelectorAll('.nav button').forEach(btn => btn.classList.toggle('active', btn === e.target));
    document.querySelectorAll('.panel').forEach(panel => panel.classList.toggle('active', panel.id === 'panel-' + tab));
    renderActivePanel();
    if(changingTab) window.scrollTo(0, scrollPositions.get(tab) || 0);
    if(tab === 'config') ensureAdminChecked();
  });
}
function bindTheme(){
  const btn = $('themeToggle');
  const mql = window.matchMedia('(prefers-color-scheme: light)');
  const apply = (light) => { document.body.classList.toggle('light', light); document.documentElement.classList.toggle('light', light); };
  const saved = readPreference('theme');
  apply(saved ? saved === 'light' : mql.matches);
  mql.addEventListener('change', e => { if(!readPreference('theme')) apply(e.matches); });
  btn.addEventListener('click', () => {
    const toLight = !document.body.classList.contains('light');
    apply(toLight);
    savePreference('theme', toLight ? 'light' : 'dark');
    if(S.openDetailKey) refreshDetail();
  });
}
function syncSortControls(){
  $('sortSelect').value = S.filters.sort;
  $('sortDirection').textContent = S.filters.dir === 'desc' ? '降序' : '升序';
}
function saveSortPreference(){
  savePreference(SORT_PREFERENCE_KEY, JSON.stringify({ sort: S.filters.sort, dir: S.filters.dir }));
}
function syncMobileFilterSummary(){
  const values = [];
  if(S.filters.os !== 'all') values.push(S.filters.os);
  if(S.filters.sort !== 'config' || S.filters.dir !== 'asc'){
    values.push($('sortSelect').selectedOptions[0].textContent + ' ' + $('sortDirection').textContent);
  }
  const summary = values.join(' · ');
  const output = $('mobileFilterValues');
  if(output.textContent !== summary) output.textContent = summary;
  $('mobileFilterSummary').hidden = values.length === 0;
}

function bindFilters(){
  syncSortControls();
  function applySort(){
    syncSortControls();
    saveSortPreference();
    renderServersViewNow();
  }
  const toggle = $('mobileFilterToggle');
  const search = $('serverSearch');
  const desktopHint = search.placeholder;
  const updateSearchHint = () => { search.placeholder = isCompactLayout() ? '搜索节点、地区等' : desktopHint; };
  updateSearchHint();
  compactLayoutQuery.addEventListener('change', updateSearchHint);
  toggle.addEventListener('click', () => {
    toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
  });
  $('mobileFilterReset').addEventListener('click', () => {
    S.filters.os = 'all';
    S.filters.sort = 'config';
    S.filters.dir = 'asc';
    applySort();
    toggle.focus();
  });
  search.addEventListener('input', e => { S.filters.query = e.target.value; scheduleServersRender(); });
  $('statusFilter').addEventListener('click', e => {
    if(e.target.tagName !== 'BUTTON') return;
    S.filters.status = e.target.dataset.filter;
    document.querySelectorAll('#statusFilter button').forEach(btn => btn.classList.toggle('active', btn === e.target));
    renderServersViewNow();
  });
  $('osFilter').addEventListener('change', e => { S.filters.os = e.target.value; renderServersViewNow(); });
  $('osFilter').addEventListener('blur', renderOsOptions);
  $('sortSelect').addEventListener('change', e => {
    S.filters.sort = e.target.value;
    if(S.filters.sort === 'config') S.filters.dir = 'asc';
    applySort();
  });
  $('sortDirection').addEventListener('click', () => {
    S.filters.dir = S.filters.dir === 'desc' ? 'asc' : 'desc';
    applySort();
  });
  document.querySelectorAll('#serversTable th[data-sort]').forEach(th => th.addEventListener('click', () => {
    if(S.filters.sort === th.dataset.sort) S.filters.dir = S.filters.dir === 'desc' ? 'asc' : 'desc';
    else S.filters.sort = th.dataset.sort;
    applySort();
  }));
}

function bindServerInteractions(){
  $('serversBody').addEventListener('click', e => {
    const row = e.target.closest('.row-server');
    if(!row || row.dataset.online !== '1') return;
    openDetail(row.dataset.key);
  });
  $('serversCards').addEventListener('click', e => {
    const card = e.target.closest('.card[data-key]');
    if(!card || card.dataset.online !== '1') return;
    openDetail(card.dataset.key);
  });
}

function adminHeaders(){
  return { 'Content-Type': 'application/json', 'Authorization': `Bearer ${S.admin.token}` };
}
async function api(path, options = {}){
  const res = await fetch(path, { ...options, headers: { ...(options.headers || {}), ...(options.auth === false ? {} : adminHeaders()) } });
  const data = await res.json().catch(() => ({}));
  if(res.status === 412) throw new Error('配置已被修改，请刷新配置并重新选择要操作的条目。');
  if(!res.ok || data.ok === false) throw new Error(data.error || res.statusText);
  return data;
}
let configReadVersion = 0;
async function ensureAdminChecked(){
  if(S.admin._checking || S.admin.saving || hasConfigDraft()) return;
  const version = configReadVersion;
  S.admin._checking = true;
  try{
    if(!S.admin.connected){
      const health = await api('/api/health', { auth:false });
      if(version !== configReadVersion) return;
      setAdminStatus(health.enabled ? '管理 API 已启用，输入 token 后可编辑配置。' : '管理 API 未启用：请在容器环境变量设置 ADMIN_TOKEN。', health.enabled ? '' : 'err');
      if(!health.enabled || !S.admin.token) return;
    }
    await loadConfig(true);
  }catch(err){
    setAdminStatus('无法连接管理 API：' + err.message, 'err');
  }finally{
    S.admin._checking = false;
  }
}
function setAdminStatus(text, cls){
  const el = $('adminStatus');
  el.className = 'admin-status' + (cls ? ' ' + cls : '');
  el.textContent = text;
}
async function loadConfig(automatic = false){
  if(S.admin.saving) return;
  const version = ++configReadVersion;
  const { selectedType, selectedIndex } = S.admin;
  let data;
  try{
    data = await api('/api/config');
  }catch(err){
    if(version === configReadVersion) throw err;
    return;
  }
  if(version !== configReadVersion) return;
  if(automatic){
    if(S.admin.saving || hasConfigDraft() || selectedType !== S.admin.selectedType || selectedIndex !== S.admin.selectedIndex) return;
    if(S.admin.connected && data.revision && data.revision === S.admin.revision) return;
  }
  const listFocused = $('configItemList').contains(document.activeElement);
  acceptConfig(data);
  S.admin.connected = true;
  setAdminStatus('已连接管理 API，配置可编辑。', 'ok');
  clearConfigForm();
  if(listFocused) $('configSearch').focus({ preventScroll: true });
}

const CONFIG_TYPES = {
  servers: {
    label: '节点',
    empty: '暂无节点配置',
    searchPlaceholder: '节点名 / 用户名 / 位置 / 主机名',
    searchFields: ['name','username','location','type','host'],
    hint: '客户端登录使用 username/password，保存后服务会热重载并让客户端自动重连。',
    fields: [
      { name:'username', label:'用户名', required:true, max:120 },
      { name:'name', label:'节点名', required:true, max:120 },
      { name:'type', label:'虚拟化', required:true, max:120, placeholder:'kvm / xen / vmware' },
      { name:'host', label:'主机名', required:true, max:120 },
      { name:'location', label:'位置', required:true, max:120, placeholder:'🇨🇳 / 上海 / hk-01' },
      { name:'password', label:'密码', required:true, max:120, keepRaw:true },
      { name:'monthstart', label:'月初日', type:'number', min:1, max:28, default:1 },
      { name:'disabled', label:'禁用节点', type:'checkbox' }
    ],
    title: item => item?.name || item?.username || '未命名节点',
    meta: item => `${item?.location || '-'} / ${item?.type || '-'} / ${item?.host || '-'}`,
    badge: item => ({ text: item?.disabled ? '禁用' : '启用', cls: item?.disabled ? 'warn' : 'ok' })
  },
  monitors: {
    label: '监测',
    empty: '暂无服务监测',
    searchPlaceholder: '名称 / 地址 / 类型',
    searchFields: ['name','host','type'],
    hint: '服务监测会写入 config.json 的 monitors 数组。',
    fields: [
      { name:'name', label:'名称', required:true, max:120 },
      { name:'host', label:'地址', required:true, max:300, placeholder:'https://example.com' },
      { name:'type', label:'类型', required:true, max:40, placeholder:'http / https / tcp' },
      { name:'interval', label:'间隔秒', type:'number', min:1, default:600 }
    ],
    title: item => item?.name || item?.host || '未命名监测',
    meta: item => `${item?.type || '-'} / ${item?.host || '-'} / ${item?.interval || '-'}s`,
    badge: item => ({ text: item?.type || '监测', cls: 'ok' })
  },
  sslcerts: {
    label: '证书',
    empty: '暂无证书配置',
    searchPlaceholder: '名称 / 域名',
    searchFields: ['name','domain'],
    hint: '证书配置会写入 config.json 的 sslcerts 数组。',
    fields: [
      { name:'name', label:'名称', required:true, max:120 },
      { name:'domain', label:'域名', required:true, max:300, placeholder:'https://example.com' },
      { name:'port', label:'端口', type:'number', min:1, max:65535, default:443 },
      { name:'interval', label:'间隔秒', type:'number', min:1, default:7200 },
      { name:'callback', label:'回调地址', max:500, placeholder:'https://yourSMSurl' }
    ],
    title: item => item?.name || item?.domain || '未命名证书',
    meta: item => `${item?.domain || '-'} / ${item?.port || 443} / ${item?.interval || '-'}s`,
    badge: () => ({ text: 'SSL', cls: 'ok' })
  },
  watchdog: {
    label: '告警',
    empty: '暂无告警规则',
    searchPlaceholder: '名称 / 规则',
    searchFields: ['name','rule'],
    hint: '告警规则会写入 config.json 的 watchdog 数组。',
    fields: [
      { name:'name', label:'名称', required:true, max:160 },
      { name:'rule', label:'规则表达式', type:'textarea', required:true, placeholder:"online4=0&online6=0" },
      { name:'interval', label:'间隔秒', type:'number', min:1, default:600 },
      { name:'callback', label:'回调地址', max:500, placeholder:'https://yourSMSurl' }
    ],
    title: item => item?.name || '未命名告警',
    meta: item => item?.rule || '-',
    badge: item => ({ text: `${item?.interval || '-'}s`, cls: 'warn' })
  }
};

function normalizeAdminConfig(config){
  const normalized = config && typeof config === 'object' ? config : {};
  ['servers','monitors','sslcerts','watchdog'].forEach(key => {
    if(!Array.isArray(normalized[key])) normalized[key] = [];
  });
  return normalized;
}
function acceptConfig(data){
  configReadVersion++;
  S.admin.config = normalizeAdminConfig(data.config);
  S.admin.revision = data.revision || '';
}
function configRevisionHeader(){
  return S.admin.revision ? { 'X-Config-Revision': S.admin.revision } : {};
}
function activeConfigDef(){
  return CONFIG_TYPES[S.admin.selectedType] || CONFIG_TYPES.servers;
}
function configItems(){
  if(!S.admin.config) S.admin.config = normalizeAdminConfig({});
  const key = S.admin.selectedType;
  if(!Array.isArray(S.admin.config[key])) S.admin.config[key] = [];
  return S.admin.config[key];
}
function activeConfigQuery(){
  return S.admin.queries[S.admin.selectedType] || '';
}
function filteredConfigItems(items, def){
  const terms = activeConfigQuery().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return items.map((item, index) => ({ item, index })).filter(({ item }) => {
    if(!terms.length) return true;
    const haystack = def.searchFields.map(field => String(item?.[field] ?? '')).join('\n').toLocaleLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}
function renderConfigList(){
  const list = $('configItemList');
  const def = activeConfigDef();
  const items = configItems();
  const visibleItems = filteredConfigItems(items, def);
  const query = activeConfigQuery();
  const lockedHeight = query.trim() ? S.admin.queryHeights[S.admin.selectedType] : 0;
  if(S.admin.selectedIndex >= items.length) S.admin.selectedIndex = -1;
  $('addConfigItemBtn').textContent = '新增' + def.label;
  const search = $('configSearch');
  search.disabled = !S.admin.connected;
  search.placeholder = def.searchPlaceholder;
  if(search.value !== query) search.value = query;
  $('configSearchCount').textContent = query.trim() ? `匹配 ${visibleItems.length} / 共 ${items.length} 项` : `共 ${items.length} 项`;
  list.style.height = lockedHeight > 0 ? `${lockedHeight}px` : '';
  document.querySelectorAll('#configTypeTabs button').forEach(btn => btn.classList.toggle('active', btn.dataset.type === S.admin.selectedType));
  list.innerHTML = visibleItems.map(({ item, index }) => {
    const badge = def.badge(item);
    const selected = S.admin.selectedIndex === index;
    return `<button type="button" class="config-row${selected ? ' active' : ''}" data-index="${index}"${selected ? ' aria-current="true"' : ''}><span><span class="name">${esc(def.title(item))}</span><span class="meta">${esc(def.meta(item))}</span></span><span class="badge ${badge.cls}">${esc(badge.text)}</span></button>`;
  }).join('') || `<div class="empty-state">${query.trim() ? `未找到匹配的${def.label}配置` : def.empty}</div>`;
}
function scrollConfigEditorIntoView(){
  if(!window.matchMedia('(max-width: 980px)').matches) return;
  const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
  requestAnimationFrame(() => {
    const editor = $('configEditorCard');
    const topbarHeight = document.querySelector('.topbar')?.getBoundingClientRect().height || 0;
    const top = window.scrollY + editor.getBoundingClientRect().top - topbarHeight - 10;
    window.scrollTo({ top:Math.max(0, top), behavior });
  });
}
function selectConfigItem(index, focusEditor){
  const item = configItems()[index];
  if(!item) return;
  S.admin.selectedIndex = index;
  renderConfigList();
  renderConfigEditor(item);
  if(focusEditor) $('configFields').querySelector('input, textarea')?.focus();
  scrollConfigEditorIntoView();
}
function renderConfigEditor(item){
  configReadVersion++;
  const def = activeConfigDef();
  $('configEditorHint').textContent = def.hint;
  $('configFields').innerHTML = def.fields.map(field => fieldHTML(field, item || {})).join('');
  syncConfigActions();
}
function syncConfigActions(){
  const editing = S.admin.selectedIndex >= 0;
  const busy = S.admin.saving;
  $('configEditorTitle').textContent = `${editing ? '编辑' : '新增'}${activeConfigDef().label}`;
  const resetTrafficBtn = $('resetTrafficBtn');
  const canResetTraffic = editing && S.admin.selectedType === 'servers';
  resetTrafficBtn.style.display = canResetTraffic ? '' : 'none';
  resetTrafficBtn.disabled = !canResetTraffic || busy;
  $('deleteConfigItemBtn').disabled = !editing || busy;
  $('configForm').querySelector('[type=submit]').disabled = busy;
  $('refreshConfigBtn').disabled = busy;
  $('adminTokenForm').querySelector('[type=submit]').disabled = busy;
  $('adminReload').disabled = busy;
}
function setConfigSaving(busy){
  if(busy) configReadVersion++;
  S.admin.saving = busy;
  S.suppressStatsReloadUntil = Date.now() + 8000;
  syncConfigActions();
}
function fieldHTML(field, item){
  const value = item[field.name] ?? field.default ?? '';
  if(field.type === 'checkbox'){
    return `<label class="check-row"><input name="${esc(field.name)}" type="checkbox" ${value ? 'checked' : ''} /> <span>${esc(field.label)}</span></label>`;
  }
  const required = field.required ? ' required' : '';
  const min = field.min != null ? ` min="${field.min}"` : '';
  const max = field.max != null ? (field.type === 'number' ? ` max="${field.max}"` : ` maxlength="${field.max}"`) : '';
  const placeholder = field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : '';
  if(field.type === 'textarea'){
    return `<label class="wide"><span>${esc(field.label)}</span><textarea name="${esc(field.name)}"${required}${placeholder}>${esc(value)}</textarea></label>`;
  }
  return `<label><span>${esc(field.label)}</span><input name="${esc(field.name)}" type="${field.type || 'text'}" value="${esc(value)}"${required}${min}${max}${placeholder} /></label>`;
}
function clearConfigForm(){
  S.admin.selectedIndex = -1;
  renderConfigList();
  renderConfigEditor();
}
function formConfigItem(){
  const elements = $('configForm').elements;
  const item = { ...configItems()[S.admin.selectedIndex] };
  activeConfigDef().fields.forEach(field => {
    const el = elements[field.name];
    if(!el) return;
    if(field.type === 'checkbox'){
      item[field.name] = el.checked;
      return;
    }
    if(field.type === 'number'){
      let value = el.value === '' ? (field.default ?? 0) : Number(el.value);
      if(!Number.isFinite(value)) value = field.default ?? 0;
      if(field.min != null) value = Math.max(field.min, value);
      if(field.max != null) value = Math.min(field.max, value);
      item[field.name] = value;
      return;
    }
    item[field.name] = field.keepRaw ? el.value : el.value.trim();
  });
  return item;
}
function configItemPath(key, index){
  if(index < 0) return `/api/${key}`;
  const current = configItems()[index] || {};
  const id = key === 'servers' ? current.username : String(index);
  return `/api/${key}/${encodeURIComponent(id || String(index))}`;
}
function configInputValue(input){
  return input.type === 'checkbox' ? input.checked : input.value;
}
function unchangedConfigInput(input, submitted){
  const baseline = submitted.has(input) ? submitted.get(input)
    : input.type === 'checkbox' ? input.defaultChecked : input.defaultValue;
  return !input.validity.badInput && configInputValue(input) === baseline;
}
// Mark the saved values as the new baseline while retaining typing, focus and caret.
function rebaseConfigEditor(item, submitted){
  for(const field of activeConfigDef().fields){
    const input = $('configForm').elements.namedItem(field.name);
    const checkbox = input.type === 'checkbox';
    const saved = checkbox ? !!item[field.name] : String(item[field.name] ?? field.default ?? '');
    const updateValue = submitted && unchangedConfigInput(input, submitted);
    const value = updateValue ? saved : configInputValue(input);
    const badInput = input.validity.badInput;
    input[checkbox ? 'defaultChecked' : 'defaultValue'] = saved;
    if(!badInput && value !== configInputValue(input)) input[checkbox ? 'checked' : 'value'] = value;
  }
}
async function writeConfigItem(remove){
  if(S.admin.saving) return;
  const key = S.admin.selectedType, index = S.admin.selectedIndex;
  const def = activeConfigDef();
  const item = remove ? configItems()[index] : formConfigItem();
  if(!remove && key === 'servers' && item.username !== configItems()[index]?.username){
    if(item.username.includes('/') || item.username.includes(':')){
      return setAdminStatus('节点登录用户名不能包含冒号或斜杠。', 'err');
    }
    if(index >= 0 && !confirm('更改用户名会新建流量账本。要保留本期流量，请只修改节点名。确认更改用户名？')) return;
  }
  if(remove && (!item || !confirm(`删除${def.label} ${def.title(item)}？`))) return;
  const inputs = () => Array.from($('configFields').querySelectorAll('input, textarea'));
  const submitted = new Map(inputs().map(input => [input, configInputValue(input)]));
  const query = activeConfigQuery();
  setConfigSaving(true);
  try{
    const data = await api(configItemPath(key, index), {
      method: remove ? 'DELETE' : index >= 0 ? 'PUT' : 'POST',
      headers: configRevisionHeader(), body: remove ? undefined : JSON.stringify(item)
    });
    if(data.config) acceptConfig(data);
    if(S.admin.selectedType === key){
      const sameRecord = S.admin.selectedIndex === index && (index >= 0 || submitted.has(inputs()[0]));
      if(remove && S.admin.selectedIndex > index) S.admin.selectedIndex--;
      if(sameRecord){
        if(remove){
          S.admin.selectedIndex = -1;
          if(inputs().every(input => unchangedConfigInput(input, submitted))) renderConfigEditor();
          else rebaseConfigEditor({}, null);
        }else{
          if(index < 0){
            S.admin.selectedIndex = configItems().length - 1;
            if(activeConfigQuery() === query) S.admin.queries[key] = '';
          }
          rebaseConfigEditor(configItems()[S.admin.selectedIndex] || item, submitted);
        }
      }
      renderConfigList();
    }
    setAdminStatus(def.label + (remove ? '配置已删除并重载。' : '配置已保存并重载。'), 'ok');
  }catch(err){
    setAdminStatus((remove ? '删除失败：' : '保存失败：') + err.message, 'err');
  }finally{
    setConfigSaving(false);
  }
}
async function resetServerTraffic(index){
  if(S.admin.saving) return;
  const server = configItems()[index];
  if(!server) return setAdminStatus('请先选择要重置月流量的节点。', 'err');
  const title = server.name || server.username || '未命名节点';
  if(!confirm(`重置节点 ${title} 的本期流量？仅重置本次已上报的方向，缺少读数的方向会保留。`)) return;
  setConfigSaving(true);
  try{
    const data = await api(`/api/servers/${encodeURIComponent(server.username)}/reset-traffic`, { method:'POST', headers: configRevisionHeader() });
    const beforeIn = humanMinMBFromB(data.stats?.month_in_before || 0);
    const beforeOut = humanMinMBFromB(data.stats?.month_out_before || 0);
    const stats = data.stats || {};
    if(stats.reset_in && stats.reset_out){
      setAdminStatus(`${title} 月流量已重置为 0（重置前 ↓${beforeIn} / ↑${beforeOut}）。`, 'ok');
    }else if(stats.reset_in || stats.reset_out){
      const cleared = stats.reset_in ? '下行' : '上行';
      const retained = stats.reset_in ? '上行' : '下行';
      const value = stats.reset_in ? stats.month_out_after : stats.month_in_after;
      setAdminStatus(`${title} ${cleared}已重置为 0。${retained}未上报，保留 ${humanMinMBFromB(value)}。`, 'warn');
    }else{
      setAdminStatus(`${title} 已收到重置响应，请核对上下行剩余流量。`, 'warn');
    }
    setTimeout(fetchData, 1500);
  }catch(err){
    setAdminStatus('重置月流量失败：' + err.message, 'err');
  }finally{
    setConfigSaving(false);
  }
}
function bindAdmin(){
  // A refresh may clear the old draft, never edits made after the request.
  $('configFields').addEventListener('input', () => { configReadVersion++; });
  $('configItemList').addEventListener('click', e => {
    const row = e.target.closest('button.config-row');
    if(row) selectConfigItem(Number(row.dataset.index), e.detail === 0);
  });
  $('adminToken').value = S.admin.token;
  $('adminTokenForm').addEventListener('submit', async e => {
    e.preventDefault();
    S.admin.token = $('adminToken').value.trim();
    savePreference('serverstatusAdminToken', S.admin.token);
    try{ await loadConfig(); }catch(err){ setAdminStatus('认证失败：' + err.message, 'err'); }
  });
  $('refreshConfigBtn').addEventListener('click', async () => { try{ await loadConfig(); }catch(err){ setAdminStatus('刷新失败：' + err.message, 'err'); } });
  $('configTypeTabs').addEventListener('click', e => {
    if(e.target.tagName !== 'BUTTON') return;
    S.admin.selectedType = e.target.dataset.type;
    clearConfigForm();
  });
  $('configSearch').addEventListener('input', e => {
    const key = S.admin.selectedType;
    const list = $('configItemList');
    const wasSearching = !!S.admin.queries[key].trim();
    const isSearching = !!e.target.value.trim();
    if(!wasSearching && isSearching) S.admin.queryHeights[key] = list.getBoundingClientRect().height;
    if(wasSearching && !isSearching) S.admin.queryHeights[key] = 0;
    S.admin.queries[key] = e.target.value;
    list.scrollTop = 0;
    renderConfigList();
  });
  $('addConfigItemBtn').addEventListener('click', () => {
    clearConfigForm();
    scrollConfigEditorIntoView();
  });
  $('resetConfigFormBtn').addEventListener('click', clearConfigForm);
  $('resetTrafficBtn').addEventListener('click', () => resetServerTraffic(S.admin.selectedIndex));
  $('adminReload').addEventListener('click', async () => {
    try{ await api('/api/reload', { method:'POST' }); setAdminStatus('配置重载已触发。', 'ok'); }
    catch(err){ setAdminStatus('重载失败：' + err.message, 'err'); }
  });
  $('configForm').addEventListener('submit', e => {
    e.preventDefault();
    writeConfigItem(false);
  });
  $('deleteConfigItemBtn').addEventListener('click', () => writeConfigItem(true));
}

$('detailClose').addEventListener('click', closeDetail);
$('detailModal').addEventListener('cancel', e => {
  e.preventDefault();
  closeDetail();
});
$('detailModal').addEventListener('keydown', e => {
  if(e.key !== 'Tab') return;
  const controls = e.currentTarget.querySelectorAll('button:enabled, a[href], [tabindex="0"]');
  const first = controls[0], last = controls[controls.length - 1];
  if(document.activeElement === (e.shiftKey ? first : last)){
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
});
$('detailModal').addEventListener('click', e => { if(e.target.id === 'detailModal') closeDetail(); });
compactLayoutQuery.addEventListener('change', renderActivePanel);
window.addEventListener('resize', debounce(() => {
  if(S.openDetailKey) refreshDetail();
}, 120));

bindTabs();
bindTheme();
bindFilters();
bindServerInteractions();
bindAdmin();
fetchData();
setInterval(fetchData, 1000);
setInterval(updateTime, 60000);
