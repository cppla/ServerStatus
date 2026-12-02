'use strict';

function formatServiceLatency(ms) {
  return ms < 1 ? '<1' : String(ms);
}

window.serviceMapPage = (() => {
  const node = id => document.getElementById(id);
  const panel = node('panel-monitors');
  const regionNames = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
  const names = { CN: '中国内地', HK: '中国香港', US: '美国', GB: '英国' };
  const codeByName = new Map(Object.entries(names).map(([code, name]) => [name, code]));
  for (const locale of ['zh-CN', 'en']) {
    for (const style of ['long', 'short']) {
      const labels = new Intl.DisplayNames(locale, { type: 'region', style });
      for (const code of window.serviceGeo.regionCodes) {
        codeByName.set(labels.of(code).toLowerCase(), code);
      }
    }
  }
  const bands = [
    { id: 'deep-green', max: 10, label: '≤10', description: '小于或等于 10 ms' },
    { id: 'green', max: 50, label: '10–50', description: '大于 10，至 50 ms' },
    { id: 'lime', max: 100, label: '50–100', description: '大于 50，至 100 ms' },
    { id: 'amber', max: 200, label: '100–200', description: '大于 100，至 200 ms' },
    { id: 'ochre', max: Infinity, label: '>200', description: '大于 200 ms' }
  ];
  function bandFor(ms) {
    return Number.isFinite(ms) ? bands.find(band => ms <= band.max).id : 'none';
  }
  const legend = node('smLatencyLegend');
  for (const band of [...bands, { id: 'none', label: '未命中', description: '当前区间内没有读数' }]) {
    const entry = document.createElement('span');
    entry.dataset.latencyBand = band.id;
    entry.textContent = band.label;
    entry.title = band.description;
    entry.setAttribute('aria-label', band.description);
    legend.append(entry);
  }
  let rows = [], targets = [], groups = [], matches = [];
  let selected = '', showAll = false, frameSignature = null, lastHits = '';
  let renderFrame = 0;
  const range = window.serviceRange.mount(node('smRange'), { onChange() {
    if (!renderFrame) renderFrame = requestAnimationFrame(() => {
      renderFrame = 0;
      filterByRange();
    });
  } });

  function region(location) {
    const raw = String(location || '').trim();
    const flag = raw.match(/\p{Regional_Indicator}{2}/u);
    let id = codeByName.get(raw.toLowerCase());
    if (flag) id = Array.from(flag[0], c => String.fromCharCode(c.codePointAt(0) - 0x1f1e6 + 65)).join('');
    else if (!id && /^[a-z]{2}$/i.test(raw)) id = raw.toUpperCase();
    return id ? [id, names[id] || regionNames.of(id)] : ['location-' + raw, raw || '位置未标注'];
  }

  function median(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  }

  function buildGroups() {
    const buckets = new Map();
    for (const row of rows) {
      if (!buckets.has(row.regionId)) buckets.set(row.regionId, []);
      buckets.get(row.regionId).push(row);
    }
    return Array.from(buckets, ([id, members]) => ({ id, name: members[0].regionName, count: members.length, members }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
  }

  function distinguishNames(members) {
    const byName = new Map();
    for (const row of members) {
      if (!byName.has(row.name)) byName.set(row.name, []);
      byName.get(row.name).push(row);
    }
    for (const duplicates of byName.values()) {
      if (duplicates.length < 2) continue;
      const hostCounts = new Map();
      for (const { host } of duplicates) hostCounts.set(host, (hostCounts.get(host) || 0) + 1);
      for (const row of duplicates) {
        row.detail = row.host && hostCounts.get(row.host) === 1 ? row.host
          : [row.host, '配置 #' + row.position].filter(Boolean).join(' · ');
        row.displayName = row.name + '（' + row.detail + '）';
      }
    }
  }

  function filterByRange(force = false) {
    const masks = rows.map(row => targets.map(t => range.matches(row.readings[t]?.ms)));
    const key = masks.map(mask => mask.map(Number).join('')).join('|');
    if (!force && key === lastHits) return;
    lastHits = key;
    rows.forEach((row, i) => { row.hitTargets = new Set(targets.filter((_, j) => masks[i][j])); });
    matches = rows.filter(row => row.hitTargets.size);
    for (const group of groups) {
      const hitRows = group.members.filter(row => row.hitTargets.size);
      group.hits = hitRows.length;
      group.hitNames = hitRows.map(row => row.displayName || row.name);
      const readings = [];
      group.medians = Object.fromEntries(targets.map(t => {
        const values = hitRows.filter(row => row.hitTargets.has(t)).map(row => row.readings[t].ms);
        readings.push(...values);
        return [t, median(values)];
      }));
      group.colorMs = median(readings);
      group.band = bandFor(group.colorMs);
    }
    const hitStats = node('smHitStats');
    hitStats.textContent = '命中 ' + matches.length + ' 个节点 · ' + groups.filter(g => g.hits).length + ' 个地区';
    hitStats.dataset.empty = String(matches.length === 0);
    drawSelection(true);
  }

  function setView(view) {
    panel.dataset.view = view;
    for (const button of node('smView').querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.view === view));
    }
  }

  function drawSelection(rebuildRegions = false) {
    const selectedGroup = groups.find(g => g.id === selected);
    if (!selectedGroup) selected = '';
    const entries = node('smRegions').children;
    const focused = document.activeElement;
    const oldIndex = Array.prototype.indexOf.call(entries, focused);
    if (rebuildRegions) renderRegions();
    for (const [index, group] of groups.entries()) {
      const pressed = group === selectedGroup;
      entries[index].disabled = !pressed && !group.hits;
      entries[index].setAttribute('aria-pressed', String(pressed));
    }
    if (oldIndex !== -1 && (document.activeElement !== focused || focused.disabled)) {
      const buttons = Array.from(entries);
      const current = buttons.findIndex(button => button.dataset.region === focused.dataset.region);
      const start = current === -1 ? oldIndex : current;
      const target = buttons.slice(start).find(button => !button.disabled)
        || buttons.slice(0, start).reverse().find(button => !button.disabled)
        || node('smRange').querySelector('[data-range-reset]');
      target.focus({ preventScroll: target.dataset.region === focused.dataset.region });
    }
    window.serviceGeo.draw(node('smGeo'), groups, selected, selectRegion);
    const clear = node('smClear');
    clear.hidden = !selectedGroup;
    if (selectedGroup) {
      clear.textContent = selectedGroup.name + ' ×';
      clear.setAttribute('aria-label', '清除' + selectedGroup.name + '筛选');
    }
    const scope = node('smListScope');
    scope.textContent = showAll ? '仅看命中' : '全部节点';
    const visible = showAll ? rows : selected ? matches.filter(row => row.regionId === selected) : matches;
    window.serviceList.draw(node('smList'), visible, targets, bandFor, selectedGroup?.name);
  }

  function selectRegion(id) {
    if (id !== selected && !groups.some(g => g.id === id && g.hits)) return;
    showAll = false;
    const mobile = isCompactLayout();
    selected = id === selected && !mobile ? '' : id;
    if (mobile) setView('list');
    drawSelection();
    if (mobile) {
      node('smListTitle').focus({ preventScroll: true });
      const headerBottom = document.querySelector('.topbar').getBoundingClientRect().bottom;
      const listTop = node('smListCard').getBoundingClientRect().top;
      window.scrollBy(0, listTop - headerBottom - 8);
    }
  }

  function renderRegions() {
    const regions = node('smRegions');
    const table = node('smRegionTable');
    table.style.setProperty('--sm-target-count', targets.length || 1);
    table.style.minWidth = targets.length > 2 ? (172 + targets.length * 64) + 'px' : '';
    node('smRegionHead').innerHTML = ['地区', '命中', ...targets].map(s => '<span>' + esc(s) + '</span>').join('');
    const existing = new Map(Array.from(regions.children, button => [button.dataset.region, button]));
    const ordered = groups.map(group => {
      let button = existing.get(group.id);
      if (!button) {
        button = document.createElement('button');
        button.type = 'button';
        button.className = 'sm-region-grid';
        button.dataset.region = group.id;
        const code = /^[A-Z]{2}$/.test(group.id) ? '<small class="sm-code">' + group.id + '</small>' : '';
        button.innerHTML = '<span class="sm-region-name">' + code + '<span></span></span><span class="sm-region-count"></span>';
      }
      existing.delete(group.id);
      button.firstElementChild.lastElementChild.textContent = group.name;
      button.children[1].textContent = group.hits;
      const description = [group.name, '共 ' + group.count + ' 个节点，命中 ' + group.hits + ' 个'];
      for (const [column, target] of targets.entries()) {
        let cell = button.children[column + 2];
        if (!cell) {
          cell = document.createElement('span');
          cell.className = 'sm-reading';
          button.append(cell);
        }
        const ms = group.medians[target];
        cell.textContent = ms === null ? '—' : formatServiceLatency(ms);
        cell.dataset.latencyBand = bandFor(ms);
        description.push(target + '区间内中位延迟 ' + (ms === null ? '无读数' : cell.textContent + ' ms'));
      }
      while (button.children.length > targets.length + 2) button.lastElementChild.remove();
      button.title = description.join('，');
      button.setAttribute('aria-label', button.title);
      return button;
    });
    for (const removed of existing.values()) removed.remove();
    // Reorder siblings around the focused button so a pending Space or pointer click survives.
    const focused = document.activeElement;
    let next = null;
    for (const button of ordered.reverse()) {
      if (button !== focused && (button.parentElement !== regions || button.nextElementSibling !== next)) {
        regions.insertBefore(button, next);
      }
      next = button;
    }
  }

  function update(servers, configuredTargets = []) {
    const signature = JSON.stringify([configuredTargets, servers.map(s => [s._key, s.location, s.name, s.host, !!(s.online4 || s.online6), monitorReadings(s)])]);
    if (signature === frameSignature) return;
    const seen = new Set(configuredTargets);
    rows = servers.map((s, index) => {
      const [regionId, regionName] = region(s.location);
      const online = Boolean(s.online4 || s.online6);
      const readings = Object.create(null);
      for (const [name, value] of monitorReadings(s)) {
        seen.add(name);
        readings[name] = online ? (monitorResult(value) || { ms: null, label: '未上报' }) : { ms: null, label: '离线' };
      }
      return { id: s._key, name: s.name || '未命名', host: String(s.host || '').trim(),
        position: index + 1, regionId, regionName, online, readings };
    });
    targets = [...seen];
    groups = buildGroups();
    for (const group of groups) distinguishNames(group.members);
    node('smMeta').textContent = rows.length + ' 个节点 · ' + groups.length + ' 个地区';
    range.setReadings(rows.flatMap(row => Object.values(row.readings).map(r => r.ms).filter(Number.isFinite)));
    filterByRange(true);
    frameSignature = signature;
  }

  node('smRegions').addEventListener('click', e => {
    const button = e.target.closest('button[data-region]');
    if (button) selectRegion(button.dataset.region);
  });
  node('smView').addEventListener('click', e => {
    const button = e.target.closest('button[data-view]');
    if (button) setView(button.dataset.view);
  });
  node('smClear').addEventListener('click', () => {
    selected = '';
    drawSelection();
    node('smListTitle').focus({ preventScroll: true });
  });
  node('smListScope').addEventListener('click', () => {
    showAll = !showAll;
    selected = '';
    drawSelection();
  });
  return { update };
})();
