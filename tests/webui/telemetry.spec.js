const { test, expect } = require('@playwright/test');

async function openWithStats(page, servers) {
  await page.route(/\/json\/stats\.json(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ updated: String(Math.floor(Date.now() / 1000)), servers, sslcerts: [] })
  }));
  await page.goto('/');
}

test('host search recognizes the same region across flags, country codes and names', async ({ page }) => {
  const locations = ['🇯🇵', '🇯🇵 东京', 'JP', '日本', 'Japan', '🇸🇬', 'Singapore', 'SG', '英国', 'UK', '东京机房', '首尔'];
  const servers = locations.map((location, index) => ({name:'node-' + index, location}));
  await openWithStats(page, servers);
  const search = page.locator('#serverSearch');
  const names = page.locator('#serversBody .node-name');
  const japan = servers.slice(0, 5).map(s => s.name);
  for (const query of ['日本', 'jp', '🇯🇵', 'Japan']) {
    await search.fill(query);
    await expect(names).toHaveText(japan);
  }
  await search.fill('🇯🇵 东京');
  await expect(names).toHaveText(['node-1']);
  await search.fill('东京');
  await expect(names).toHaveText(['node-1', 'node-10']);
  await search.fill('🇬🇧');
  await expect(names).toHaveText(['node-8', 'node-9']);
  await page.setViewportSize({width:390, height:844});
  await search.fill('日本');
  await expect(page.locator('#serversCards .node-name')).toHaveText(japan);
});

for (const legacy of [false, true]) {
  test(`node details keep their history after reordering a ${legacy ? 'legacy' : 'current'} snapshot`, async ({ page }) => {
    const a = { name: '同名', host: 'host-A', location: 'SG', type: 'kvm', online4: true, load_1: 1 };
    const b = { ...a, host: legacy ? 'host-B' : 'host-A', load_1: 20 };
    if (!legacy) {
      a.node_id = 'public-a';
      b.node_id = 'public-b';
    }
    const stats = { servers: [a, b] };
    await page.route('**/json/stats.json*', route => route.fulfill({ json: stats }));
    await page.goto('/');
    await page.locator('button.node-name').first().click();
    const detail = page.getByRole('dialog');
    await expect(detail).toContainText('host-A');
    a.load_1 = 2;
    stats.servers.reverse();
    stats.reload = true;
    await page.evaluate(() => fetchData());
    await expect(detail).toBeVisible();
    await expect(detail).toContainText('host-A');
    const history = await page.evaluate(() => S.loadHist[S.openDetailKey].l1);
    expect(history).toContain(1);
    expect(history.at(-1)).toBe(2);
    expect(history).not.toContain(20);
    stats.servers = [b];
    await page.evaluate(() => fetchData());
    await expect(detail).toBeHidden();
  });
}

test('an active search remains clearable when the host count falls to ten', async ({ page }) => {
  const servers = Array.from({ length: 11 }, (_, i) => ({ name: 'node-' + i, online4: true }));
  await openWithStats(page, servers);
  const search = page.locator('#serverSearch');
  await search.fill('node-10');
  await expect(page.locator('#serversBody tr.row-server')).toHaveCount(1);
  servers.pop();
  await page.evaluate(() => fetchData());
  await expect(page.locator('#serversBody')).toHaveText('无数据');
  await expect(search).toBeVisible();
  await search.fill('');
  await expect(page.locator('#serversBody tr.row-server')).toHaveCount(10);
});

test('an empty desktop search shows its message after returning from the mobile layout', async ({ page }) => {
  await openWithStats(page, Array.from({ length: 11 }, (_, i) => ({ name: 'node-' + i, online4: true })));
  await page.locator('#serverSearch').fill('missing');
  await expect(page.locator('#serversBody .empty-row')).toBeVisible();
  await page.setViewportSize({ width: 600, height: 800 });
  await expect(page.locator('#serversCards .empty-state')).toBeVisible();
  await page.setViewportSize({ width: 1000, height: 800 });
  await expect(page.locator('#serversBody .empty-row')).toHaveText('无数据');
  await expect(page.locator('#serversBody .empty-row')).toBeVisible();
});

test('monthly totals include offline usage and support legacy snapshots', async ({ page }) => {
  const offline = { name: 'offline', online4: false, month_network_in: 5_000_000, month_network_out: 0 };
  const legacy = { name: 'legacy', online4: true, network_in: 4_000_000, last_network_in: 1_000_000,
    network_out: 4_000_000, last_network_out: 2_000_000 };
  await openWithStats(page, [offline, legacy]);
  const card = name => page.locator('#overviewCards .overview-card', { hasText: name }).locator('.value');
  await expect(card('本月下行')).toHaveText('8.0MB');
  await expect(card('本月上行')).toHaveText('2.0MB');
  // Fresh raw counters after a reset must not replace the explicit monthly usage.
  Object.assign(offline, { online4: true, network_in: 2_000_000, network_out: 2_000_000 });
  await page.evaluate(() => fetchData());
  await expect(card('本月下行')).toHaveText('8.0MB');
  await expect(card('本月上行')).toHaveText('2.0MB');
});

test('node details show the reported traffic period for both directions across updates', async ({ page }) => {
  const node = { name: 'billing', online4: true, traffic_period_in: '2026-11-17', traffic_period_out: '2026-11-17' };
  await openWithStats(page, [node]);
  await expect(page.locator('#overviewCards')).not.toContainText('2026-11-17');
  await expect(page.locator('#serversBody')).not.toContainText('2026-11-17');
  await page.locator('#serversBody .row-server').click();
  const period = label => page.locator('#detailContent .kv').filter({ has: page.getByText(label, { exact: true }) }).locator('.mono');
  await expect(period('最近账期起算日')).toHaveText('2026-11-17');

  node.traffic_period_in = '2026-12-17';
  await page.evaluate(() => fetchData());
  await expect(period('下行最近账期起算日')).toHaveText('2026-12-17');
  await expect(period('上行最近账期起算日')).toHaveText('2026-11-17');

  node.online4 = false;
  delete node.traffic_period_in;
  await page.evaluate(() => fetchData());
  await expect(period('下行最近账期起算日')).toHaveText('未提供');
  await expect(period('上行最近账期起算日')).toHaveText('2026-11-17');

  delete node.traffic_period_out;
  await page.evaluate(() => fetchData());
  await expect(period('最近账期起算日')).toHaveText('未提供');
});

for (const width of [1280, 390]) {
  test(`only flagged node details request a billing review at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const node = { name: 'billing-node', online4: true };
    await openWithStats(page, [node]);
    await page.locator('button.node-name:visible').click();
    const note = page.getByRole('dialog').getByRole('note');
    await expect(note).toHaveCount(0);

    node.traffic_needs_review = true;
    await page.evaluate(() => fetchData());
    await expect(note).toContainText('计费前请核对出口记录');
    for (const selector of ['#serversBody', '#serversCards', '#overviewCards']) {
      await expect(page.locator(selector)).not.toContainText('待核对');
    }
    node.online4 = false;
    await page.evaluate(() => fetchData());
    await expect(note).toBeVisible();

    for (const cleared of [false, 'true']) {
      node.traffic_needs_review = cleared;
      await page.evaluate(() => fetchData());
      await expect(note).toHaveCount(0);
    }
  });
}

function serviceValues(page, name) {
  const table = page.locator('#smList');
  return table.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) }).locator('.sml-value');
}

for (const width of [1280, 390]) {
  test(`all service nodes expose pending, failed, submillisecond and offline readings at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openWithStats(page, [
      { name: 'unmatched', location: 'SG', online4: true, custom: 'first=pending;down=failed;local=0ms;old=0' },
      { name: 'matching', location: 'US', online4: true, custom: 'normal=35' },
      { name: 'offline', location: 'SG', online4: false, custom: 'normal=35' }
    ]);
    await page.getByRole('button', { name: '服务', exact: true }).click();
    await expect(page.locator('#smHitStats')).toHaveText('命中 2 个节点 · 2 个地区');
    await page.getByRole('slider', { name: '延迟下限' }).fill('1');
    await expect(page.locator('#smHitStats')).toHaveText('命中 1 个节点 · 1 个地区');
    const marker = page.locator('.smgeo-marker[data-region="SG"]');
    await expect(marker).toHaveAttribute('data-hits', '0');
    if (width === 390) await page.getByRole('button', { name: '列表', exact: true }).click();
    const names = page.locator('#smList tbody th');
    await expect(names).toHaveText(['matching']);
    await page.getByRole('button', { name: '全部节点', exact: true }).click();
    await expect(names).toHaveText(['matching', 'offline', 'unmatched']);
    await expect(serviceValues(page, 'unmatched')).toHaveText(['待探测', '连接失败', '<1 ms', '状态未知', '未上报']);
    await expect(serviceValues(page, 'offline')).toHaveText(Array(5).fill('离线'));
    await expect(serviceValues(page, 'matching').last()).toHaveText('35 ms');
    await expect(page.locator('#smList .sml-hit')).toHaveText(['35 ms']);
    await expect(marker).toHaveAttribute('data-hits', '0');
    await expect(page.locator('#smHitStats')).toHaveText('命中 1 个节点 · 1 个地区');

    await page.getByRole('button', { name: '仅看命中', exact: true }).click();
    await expect(names).toHaveText(['matching']);
  });
}

test('an older polling response cannot replace a newer snapshot', async ({ page }) => {
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  let count = 0;
  await page.route('**/json/stats.json*', async route => {
    const first = ++count === 1;
    if (first) await delayed;
    await route.fulfill({ json: {
      updated: first ? 100 : 101, sslcerts: [],
      servers: [{ name: first ? 'older' : 'newer', online4: true }]
    } });
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#serversBody')).toContainText('newer');
  const firstResponse = page.waitForResponse(async response => response.url().includes('/json/stats.json') && (await response.json()).updated === 100);
  release();
  await firstResponse;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(page.locator('#serversBody')).toContainText('newer');
  expect(await page.evaluate(() => S.updated)).toBe(101);
});

test('loss of a probe leaves a gap for both current and legacy agents', async ({ page }) => {
  const server = { name: 'latency', online4: true, time_10010: 22, ping_10010: 0 };
  await openWithStats(page, [server]);
  const last = () => page.evaluate(() => Object.values(S.hist)[0].cu.at(-1));
  await expect.poll(last).toBe(22);
  server.time_10010 = -1;
  await page.evaluate(() => fetchData());
  expect(await last()).toBeNull();
  Object.assign(server, { ping_10010: 100, time_10010: 22 });
  await page.evaluate(() => fetchData());
  expect(await last()).toBeNull();
  Object.assign(server, { ping_10010: 0, time_10010: 0 });
  await page.evaluate(() => fetchData());
  expect(await last()).toBe(0);
});

test('capacity uses decimal GB and identifies partially visible disks', async ({ page }) => {
  const server = { name: 'capacity', online4: true, memory_total: 8388608, memory_used: 0,
    hdd_total: 10240, hdd_used: 0, hdd_incomplete: true };
  await openWithStats(page, [server]);
  const gauge = page.locator('#serversBody [data-type=hdd]');
  await expect(gauge).toContainText('部分');
  await page.locator('#serversBody .row-server').click();
  await expect(page.locator('#detailContent [data-kind=mem] strong')).toHaveText('0.0MB / 8.6GB');
  await expect(page.locator('#detailContent [data-kind=hdd] strong')).toHaveText('0.0MB / 10.7GB');
  await expect(page.locator('#detailContent [data-kind=hdd]')).toContainText('仅含已采集磁盘');
  delete server.hdd_incomplete;
  await page.evaluate(() => fetchData());
  await expect(gauge).not.toContainText('部分');
  await expect(page.locator('#detailContent [data-kind=hdd]')).not.toContainText('仅含已采集磁盘');
});

test('disk I/O in node details distinguishes small readings, zero and missing data', async ({ page }) => {
  const server = { name: 'disk-io', online4: true, io_read: 0, io_write: 24_576 };
  await openWithStats(page, [server]);
  await page.locator('#serversBody .row-server').click();
  const io = page.locator('#detailContent .resource-mini strong');
  await expect(io).toHaveText('读 0B / 写 24.6KB');

  Object.assign(server, { io_read: 2_000_000, io_write: 1 });
  await page.evaluate(() => fetchData());
  await expect(io).toHaveText('读 2.0MB / 写 1B');

  delete server.io_read;
  Object.assign(server, { io_write: 0, missing_metrics: ['io_write'] });
  await page.evaluate(() => fetchData());
  await expect(io).toHaveText('读 — / 写 —');
});

for (const width of [1280, 390]) {
  test(`node details keep and restore keyboard focus across updates at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    const online = { name: 'keyboard-node', online4: true, cpu: 10 };
    const otherNodes = Array.from({ length: 9 }, (_, i) => ({ name: `node-${i}`, online6: true }));
    await openWithStats(page, [{ name: 'offline-first' }, online, ...otherNodes]);

    const list = page.locator(width === 390 ? '#serversCards' : '#serversBody');
    const trigger = list.getByRole('button', { name: /keyboard-node/ });
    const close = page.getByRole('button', { name: '关闭', exact: true });
    const dialog = page.getByRole('dialog');
    await expect(list.getByText('offline-first', { exact: true })).toBeVisible();
    if (width === 390) {
      const toggle = page.getByRole('button', { name: '筛选', exact: true });
      await expect(page.locator('#sortDirection')).toBeHidden();
      await page.getByRole('button', { name: '异常', exact: true }).focus();
      await page.keyboard.press('Tab');
      await expect(trigger).toBeFocused();
      await toggle.focus();
      await page.keyboard.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    }
    await page.locator('#sortDirection').focus();
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();

    online.cpu = 20;
    await page.evaluate(() => fetchData());
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toContainText(online.name);
    await expect(close).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(close).toBeFocused();

    online.cpu = 30;
    await page.evaluate(() => fetchData());
    await expect(close).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Space');
    await expect(close).toBeFocused();
    await close.click();
    await expect(trigger).toBeFocused();

    const second = list.locator('[data-key]').filter({ hasText: 'node-0' });
    await second.locator('.caps-traffic').click();
    await expect(dialog).toContainText('node-0');
    await expect(close).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(close).toBeFocused();
    await close.click();
    await expect(second.getByRole('button', { name: /node-0/ })).toBeFocused();
  });

  test(`node status distinguishes offline, warnings and severe alerts at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    const offline = {
      name: 'offline-node', online4: false, online6: false, month_network_in: 5_000_000,
      month_network_out: 2_000_000, network_in: 9_000_000, network_out: 7_000_000
    };
    const healthy = { name: 'zero-readings', online4: true, ping_10010: 0, load_1: 0, cpu: 0,
      ping_189: 0, missing_metrics: ['ping_189'] };
    const warning = { name: '🐢🇸🇬2️⃣', online6: true, hdd_used: 88, hdd_total: 100, ping_189: 34 };
    const critical = { name: 'loss-alert', online4: true, ping_189: 52 };
    const otherNodes = Array.from({ length: 7 }, (_, i) => ({ name: `other-${i}`, online4: true }));
    await openWithStats(page, [offline, healthy, warning, critical, ...otherNodes]);

    const nodes = page.locator(width === 390 ? '#serversCards .card' : '#serversBody .row-server');
    const row = name => nodes.filter({ hasText: name });
    const offlineIcon = row(offline.name).getByRole('img', { name: '离线', exact: true });
    await expect(offlineIcon).toBeVisible();
    await expect(row(offline.name).locator('.node-identity')).toHaveText(offline.name, { useInnerText: true });
    const offlineStroke = await offlineIcon.evaluate(el => getComputedStyle(el).strokeWidth);
    await expect(offlineIcon).toHaveCSS('fill', 'none');
    await expect(row('offline-node')).toContainText('5.0MB');
    await expect(row('offline-node')).toContainText('9.0MB');
    await expect(row('offline-node')).not.toContainText('0%');
    await expect(row('offline-node')).not.toContainText('0.0KB');
    await expect(row('offline-node')).toContainText('—');

    await expect(row('zero-readings')).toContainText('0.00');
    await expect(row('zero-readings').locator('.bucket label')).toHaveText(['0%', '—', '—']);
    await expect(row(healthy.name).getByRole('img', { name: /在线告警|在线严重/ })).toHaveCount(0);

    for (const [node, severity, reasons] of [
      [warning, '在线告警', ['磁盘88%', '电信丢包34%']],
      [critical, '在线严重', ['电信丢包52%']]
    ]) {
      const item = row(node.name);
      const icon = item.getByRole('img', { name: severity, exact: true });
      await expect(icon).toBeVisible();
      await expect(item).not.toContainText(/在线告警|在线严重|电信丢包|磁盘\s*88%/, { useInnerText: true });
      const name = item.locator('.node-name');
      await expect(name).toHaveText(node.name);
      await expect(async () => {
        // A stats poll can replace the mobile cards. Compare all boxes from one render.
        const boxes = await icon.evaluate(el => {
          const list = el.closest('#serversCards, #serversBody');
          const offline = list?.querySelector('.node-state-icon[data-state="offline"]');
          const label = el.parentElement?.querySelector('.node-name');
          if (!offline || !label) return null;
          return [label, el, offline].map(node => node.getBoundingClientRect().toJSON());
        });
        expect(boxes).not.toBeNull();
        const [labelBox, iconBox, offlineBox] = boxes;
        expect(iconBox.width).toBeGreaterThan(0);
        expect(iconBox.height).toBeGreaterThan(0);
        expect(iconBox.width).toBe(offlineBox.width);
        expect(iconBox.height).toBe(offlineBox.height);
        const gap = iconBox.left - labelBox.right;
        expect(gap).toBeGreaterThan(0);
        expect(gap).toBeLessThanOrEqual(16);
        const center = iconBox.top + iconBox.height / 2;
        expect(center).toBeGreaterThan(labelBox.top);
        expect(center).toBeLessThan(labelBox.bottom);
      }).toPass({ timeout: 5000 });
      await expect(icon).toHaveCSS('stroke-width', offlineStroke);
      await expect(icon).toHaveCSS('fill', 'none');

      await name.click();
      const title = page.locator('#detailTitle');
      await expect(title).toBeVisible();
      await expect(title).not.toContainText(/在线告警|在线严重/, { useInnerText: true });
      const badges = title.locator('.node-status');
      await expect(badges).toHaveText(reasons, { useInnerText: true });
      for (const badge of await badges.all()) {
        await expect(badge.locator('svg')).toBeVisible();
      }
      await page.locator('#detailClose').click();
    }

    await page.getByRole('button', { name: '异常', exact: true }).click();
    await expect(nodes).toHaveCount(2);
    await page.getByRole('button', { name: '离线', exact: true }).click();
    await expect(nodes).toHaveCount(1);
    await expect(nodes).toContainText('offline-node');
    await page.getByRole('button', { name: '全部', exact: true }).click();
    Object.assign(critical, { online4: false });
    await page.evaluate(() => fetchData());
    await expect(row('loss-alert').getByRole('img', { name: '离线', exact: true })).toBeVisible();
    await expect(row('loss-alert').getByRole('img', { name: '在线严重' })).toHaveCount(0);
    await expect(row('loss-alert')).not.toContainText('52%');
  });
}

test('service nodes with the same name and region use public host labels across updates', async ({ page }) => {
  const server = (name, location, host) => ({ name, location, host, online4: true, custom: 'probe=39' });
  const servers = [server('同名', 'CN', 's2'), server('同名', '🇨🇳', 'wlcb3'), server('同名', 'US', 'unique'),
    server('共享', 'SG', 'shared'), server('共享', 'SG', 'shared'), server('共享', 'SG', '')];
  await openWithStats(page, servers);
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.getByRole('slider', { name: '延迟上限' }).fill('80');
  const names = page.locator('#smList tbody .sml-name');
  await expect(names.locator('.sml-host')).toHaveCount(5);
  await expect(names.locator('.sml-host')).toHaveText(['shared · 配置 #4', 'shared · 配置 #5', '配置 #6', 's2', 'wlcb3']);
  await expect(names.filter({ hasText: 'unique' })).toHaveCount(0);
  const marker = page.locator('.smgeo-marker[data-region="CN"]');
  await marker.locator('.smgeo-dot').hover();
  await expect(page.locator('.smgeo-tooltip-names')).toHaveText('同名（s2）、同名（wlcb3）');
  servers[1].host = 'wlcb4';
  await page.evaluate(() => fetchData());
  await expect(names.locator('.sml-host').last()).toHaveText('wlcb4');
  await expect(page.locator('.smgeo-tooltip-names')).toHaveText('同名（s2）、同名（wlcb4）');
  servers[1].custom = 'probe=241';
  await page.evaluate(() => fetchData());
  await expect(names.locator('.sml-host').last()).toHaveText('s2');
});

for (const [width, count] of [[320, 3], [390, 2], [1280, 20]]) {
  test(`service list keeps ${count} target columns readable inside its scroller at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height:800 });
    const targets = Array.from({length:count}, (_, i) => i === count - 1 ? '跨区域服务健康探测生产终点' : '目标' + (i + 1));
    await openWithStats(page, [{ name:'样例节点', location:'SG', online4:true,
      monitor_results:targets.map((target, i) => [target, i === 0 ? '39' : '1234']) }]);
    await page.getByRole('button', { name:'服务', exact:true }).click();
    if (width < 700) await page.getByRole('button', { name:'列表', exact:true }).click();
    const scroller = page.locator('#smList .sml-scroll');
    await expect(scroller.locator('.sml-number')).toHaveCount(count);
    const boxes = await scroller.evaluate(el => {
      const clipped = [...el.querySelectorAll('.sml-reading-head .sml-col-label, .sml-value .sml-measure')].filter(item => {
        const text = document.createRange();
        text.selectNodeContents(item);
        const contents = text.getBoundingClientRect(), cell = item.closest('th,td').getBoundingClientRect();
        return contents.left < cell.left - 1 || contents.right > cell.right + 1 || item.scrollWidth > item.clientWidth + 1;
      });
      el.scrollLeft = el.scrollWidth;
      const last = el.querySelector('.sml-value:last-child').getBoundingClientRect(), boundary = el.getBoundingClientRect();
      return { clipped:clipped.map(item => item.textContent), scroll:el.scrollLeft,
        lastVisible:last.right <= boundary.right + 1 && last.left >= boundary.left - 1,
        pageWidth:document.documentElement.scrollWidth };
    });
    expect(boxes.clipped).toEqual([]);
    expect(boxes.scroll).toBeGreaterThan(0);
    expect(boxes.lastVisible).toBe(true);
    expect(boxes.pageWidth).toBeLessThanOrEqual(width);
  });
}

test('configured service columns survive offline snapshots and follow configuration changes', async ({ page }) => {
  const stats = { monitor_targets: ['probe', 'probe (2)'], servers: [{ name: 'sg', location: 'SG' }] };
  await page.route('**/json/stats.json*', route => route.fulfill({ json: stats }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.getByRole('button', { name: '全部节点', exact: true }).click();
  const headings = page.locator('#smList .sml-col-label');
  await expect(headings).toHaveText(['节点', '地区', 'probe', 'probe (2)']);
  await expect(serviceValues(page, 'sg')).toHaveText(['离线', '离线']);
  stats.monitor_targets = ['new probe'];
  await page.evaluate(() => fetchData());
  await expect(headings).toHaveText(['节点', '地区', 'new probe']);
  stats.servers[0].online4 = true;
  await page.evaluate(() => fetchData());
  await expect(serviceValues(page, 'sg')).toHaveText(['未上报']);
  stats.monitor_targets = [];
  await page.evaluate(() => fetchData());
  await expect(headings).toHaveText(['节点', '地区']);
});

test('monitor results preserve delimiters and still accept legacy readings', async ({ page }) => {
  await openWithStats(page, [
    { name: 'old', online4: true, custom: 'payments;asia=0ms;backup=32' },
    { name: 'new', online4: true, custom: 'a=12;b=3', monitor_results: [['a=12;b', '3']] }
  ]);
  await page.locator('#navTabs button[data-tab="monitors"]').click();
  await page.getByRole('button', { name: '全部节点', exact: true }).click();
  await expect(page.locator('#smList .sml-col-label')).toHaveText(['节点', '地区', 'payments;asia', 'backup', 'a=12;b']);
  await expect(serviceValues(page, 'old')).toHaveText(['<1 ms', '32 ms', '未上报']);
  await expect(serviceValues(page, 'new')).toHaveText(['未上报', '未上报', '3 ms']);
});

test('latency range endpoints include fast and slow successes in the histogram, map and list', async ({ page }) => {
  const readings = ['0ms', '1', '300', '301', '423', '0', 'failed', 'pending'];
  const servers = readings.map((value, i) => ({ name: 's' + i, location: 'SG', online4: true, custom: 'probe=' + value }));
  servers.push({ name: 'offline', location: 'SG', online4: false, custom: 'probe=10' });
  await openWithStats(page, servers);
  await page.getByRole('button', { name: '服务', exact: true }).click();
  const low = page.getByRole('slider', { name: '延迟下限' });
  const high = page.getByRole('slider', { name: '延迟上限' });
  const values = page.locator('#smList .sml-hit');
  const marker = page.locator('.smgeo-marker[data-region="SG"]');
  const bins = page.locator('[data-range-histogram] [data-bucket]');
  const median = page.locator('#smRegions [data-region="SG"] .sm-reading');

  await expect(low).toHaveValue('0');
  await expect(high).toHaveValue('301');
  const interval = page.locator('[data-range-value]');
  await expect(interval).toHaveText('全部延迟');
  await expect(values).toHaveText(['<1 ms', '1 ms', '300 ms', '301 ms', '423 ms']);
  await expect(marker).toHaveAttribute('data-hits', '5');
  await expect(median).toHaveText('300');
  expect(await bins.evaluateAll(bars => bars.reduce((sum, bar) => sum + Number(bar.dataset.count), 0))).toBe(5);

  await high.press('Home');
  await expect(interval).toHaveText('<1 ms');
  await expect(values).toHaveText(['<1 ms']);
  await expect(median).toHaveText('<1');
  await expect(marker).toHaveAttribute('aria-label', /中位数 <1 ms/);
  await expect(bins.first()).toHaveAttribute('data-selected', '1');
  await expect(bins.last()).toHaveAttribute('data-selected', '0');
  await high.press('ArrowRight');
  await low.press('ArrowRight');
  await expect(values).toHaveText(['1 ms']);
  await expect(bins.first()).toHaveAttribute('data-selected', '0');

  await high.press('End');
  await low.press('End');
  await expect(interval).toHaveText('>300 ms');
  await expect(values).toHaveText(['301 ms', '423 ms']);
  await expect(marker).toHaveAttribute('data-hits', '2');
  await expect(marker).toHaveAttribute('data-color-ms', '362');
  await expect(median).toHaveText('362');
  await expect(bins.last()).toHaveAttribute('data-selected', '2');
  await low.press('ArrowLeft');
  await high.press('ArrowLeft');
  await expect(values).toHaveText(['300 ms']);
  await expect(bins.last()).toHaveAttribute('data-selected', '0');
});

test('reported service targets drive columns, pooled region medians and latency colors', async ({ page }) => {
  const servers = [
    { name: 'A', location: 'SG', online4: true, custom: '电信=10;联通=11;移动=50' },
    { name: 'B', location: 'SG', online6: true, custom: '电信=51;联通=100;移动=101' },
    { name: 'C', location: 'US', online4: true, custom: '电信=200;联通=201' }
  ];
  await openWithStats(page, servers);
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await expect(page.locator('#smList .sml-col-label')).toHaveText(['节点', '地区', '电信', '联通', '移动']);
  await expect(page.locator('#smRegionHead span')).toHaveText(['地区', '命中', '电信', '联通', '移动']);
  const low = page.getByRole('slider', { name: '延迟下限' });
  const high = page.getByRole('slider', { name: '延迟上限' });
  await low.fill('20');
  await high.fill('80');
  await expect(page.locator('#smHitStats')).toHaveText('命中 2 个节点 · 1 个地区');
  await expect(page.locator('#smRegions [data-region="SG"] .sm-reading')).toHaveText(['51', '—', '50']);
  await expect(page.locator('#smList .sml-hit')).toHaveText(['50 ms', '51 ms']);
  const sg = page.locator('.smgeo-marker[data-region="SG"]');
  const us = page.locator('.smgeo-marker[data-region="US"]');
  await expect(sg).toHaveAttribute('data-color-ms', '50.5');
  await expect(sg).toHaveAttribute('data-band', 'lime');
  await expect(us).toHaveAttribute('data-band', 'none');

  await low.press('Home');
  await expect(page.locator('#smList .sml-hit')).toHaveText(['10 ms', '11 ms', '50 ms', '51 ms']);
  await expect(sg).toHaveAttribute('data-color-ms', '30.5');
  await expect(sg).toHaveAttribute('data-band', 'green');

  await high.press('End');
  await expect(page.locator('#smHitStats')).toHaveText('命中 3 个节点 · 2 个地区');
  await expect(page.locator('#smRegions [data-region="SG"] .sm-reading')).toHaveText(['30.5', '55.5', '75.5']);
  await expect(us).toHaveAttribute('data-color-ms', '200.5');
  await expect(us).toHaveAttribute('data-band', 'ochre');
  const bands = ['deep-green', 'green', 'green', 'lime', 'lime', 'amber', 'amber', 'ochre'];
  await expect(page.locator('#smList .sml-hit')).toHaveText(['10 ms', '11 ms', '50 ms', '51 ms', '100 ms', '101 ms', '200 ms', '201 ms']);
  expect(await page.locator('#smList .sml-hit').evaluateAll(cells => cells.map(cell => cell.dataset.latencyBand))).toEqual(bands);
  await expect(serviceValues(page, 'C').last()).toHaveText('未上报');

  servers[0].custom = '电信=10;联通=11';
  servers[1].custom = '电信=51;联通=100';
  await page.evaluate(() => fetchData());
  await expect(page.locator('#smList .sml-col-label')).toHaveText(['节点', '地区', '电信', '联通']);
  await expect(page.locator('#smRegionHead span')).toHaveText(['地区', '命中', '电信', '联通']);
});

for (const width of [1280, 390]) {
  test(`service range and region selection survive polling and config reloads at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 810 });
    const servers = [
      { name: 'Singapore node', location: 'SG', online4: true, custom: 'probe=40' },
      { name: 'US node', location: 'US', online4: true, custom: 'probe=50' }
    ];
    let stats = { servers };
    await page.route('**/json/stats.json*', route => route.fulfill({ json: stats }));
    await page.goto('/');
    await page.getByRole('button', { name: '服务', exact: true }).click();
    const marker = page.locator('.smgeo-marker[data-region="SG"]');
    const region = page.locator('#smRegions [data-region="SG"]');
    const clear = page.getByRole('button', { name: '清除新加坡筛选' });
    const names = page.locator('#smList tbody th');
    const update = () => page.evaluate(() => fetchData());
    await page.getByRole('slider', { name: '延迟上限' }).fill('80');
    await marker.press('Enter');
    await expect(names).toHaveText(['Singapore node']);

    servers[0].custom = 'probe=81';
    await update();
    await expect(clear).toBeVisible();
    await expect(region).toHaveAttribute('aria-pressed', 'true');
    await expect(marker).toHaveAttribute('aria-pressed', 'true');
    await expect(marker).toHaveAttribute('data-hits', '0');
    await expect(names).toHaveCount(0);
    await expect(page.locator('#smList .sml-empty')).toHaveText('新加坡在当前延迟范围内暂无匹配节点。');
    servers[0].custom = 'probe=40';
    await update();
    await expect(names).toHaveText(['Singapore node']);

    const low = page.getByRole('slider', { name: '延迟下限' });
    await low.press('End');
    await expect(names).toHaveCount(0);
    await expect(clear).toBeVisible();
    await low.press('Home');
    await expect(names).toHaveText(['Singapore node']);

    stats = { reload: true };
    await update();
    await expect(clear).toBeVisible();
    await expect(names).toHaveText(['Singapore node']);

    stats = { reload: true, servers, monitor_targets: ['new target', 'probe'] };
    await update();
    await expect(page.locator('#smList .sml-col-label')).toHaveText(['节点', '地区', 'new target', 'probe']);
    await expect(page.locator('[data-range-value]')).toHaveText('≤80 ms');
    await expect(clear).toBeVisible();
    await expect(names).toHaveText(['Singapore node']);

    servers.shift();
    await update();
    await expect(names).toHaveText(['US node']);
    await expect(clear).toBeHidden();
    await expect(page.locator('#smListCard')).toBeVisible();
    await expect(page.locator('[data-range-value]')).toHaveText('≤80 ms');
  });
}

test('an open map cluster follows new snapshots and returns focus when its regions disappear or stop matching', async ({ page }) => {
  await page.setViewportSize({ width:390, height:810 });
  const server = location => ({ name:location, location, online4:true, custom:'probe=40' });
  const servers = ['BE', 'DE', 'US'].map(server);
  await openWithStats(page, servers);
  await page.getByRole('button', { name:'服务', exact:true }).click();
  const cluster = page.locator('#smGeo .smgeo-cluster');
  const dialog = page.getByRole('dialog', { name:'选择相邻地区' });
  const update = () => page.evaluate(() => fetchData());
  await page.getByRole('slider', { name: '延迟上限' }).fill('80');
  await cluster.press('Enter');
  await expect(dialog.locator('[data-region]')).toHaveCount(2);
  await dialog.locator('[data-region="DE"]').focus();

  servers.push(server('NL'));
  await update();
  await expect(dialog.locator('[data-region="NL"]')).toBeEnabled();
  await expect(dialog.locator('[data-region="DE"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cluster).toBeFocused();
  await cluster.press('Space');

  servers.splice(0, servers.length, server('US'));
  await update();
  const us = page.locator('#smGeo .smgeo-marker[data-region="US"]');
  await expect(dialog).toBeHidden();
  await expect(us).toBeFocused();

  servers.push(server('BE'), server('DE'));
  await update();
  await cluster.press('Enter');
  await dialog.locator('[data-region="DE"]').focus();
  servers[2].custom = 'probe=200';
  await update();
  await expect(dialog.locator('[data-region="BE"]')).toBeFocused();
  servers[1].custom = 'probe=200';
  await update();
  await expect(dialog).toBeHidden();
  await expect(us).toBeFocused();
  await expect(cluster).toHaveAttribute('aria-disabled','true');
  await expect(cluster).toHaveAttribute('tabindex','-1');
  await cluster.dispatchEvent('click');
  await cluster.dispatchEvent('keydown', {key:'Enter'});
  await expect(dialog).toBeHidden();
});

test('codes, flags and region names share one map marker and median', async ({ page }) => {
  const servers = ['JP', '🇯🇵', '日本'].map((location, i) => ({
    name: 'node-' + i, location, online4: true, custom: 'probe=' + (30 + i * 10)
  }));
  await openWithStats(page, servers);
  await page.getByRole('button', { name: '服务', exact: true }).click();
  const japan = page.locator('#smRegions [data-region=JP]');
  await expect(page.locator('#smMeta')).toHaveText('3 个节点 · 1 个地区');
  await expect(japan.locator('.sm-reading')).toHaveText('40');
  await expect(page.locator('#smGeo [data-region=JP]')).toHaveAttribute('data-hits', '3');
  await japan.click();
  await expect(page.locator('#smList tbody th')).toHaveCount(3);

  servers[0].location = 'japan';
  servers.push({ name: 'private', location: '日本机房 A', online4: true, custom: 'probe=60' });
  await expect(page.locator('#smMeta')).toHaveText('4 个节点 · 2 个地区');
  await expect(japan.locator('.sm-region-count')).toHaveText('3');
  await expect(japan).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#smRegions')).toContainText('日本机房 A');
  await expect(page.locator('#smList tbody th')).toHaveCount(3);
});
