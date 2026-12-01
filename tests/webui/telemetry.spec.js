const { test, expect } = require('@playwright/test');

async function openWithStats(page, servers) {
  await page.route(/\/json\/stats\.json(?:\?|$)/, route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ updated: String(Math.floor(Date.now() / 1000)), servers, sslcerts: [] })
  }));
  await page.goto('/');
}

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

for (const compact of [false, true]) {
  test(`service probes distinguish a failed, pending and submillisecond connection (${compact ? 'cards' : 'table'})`, async ({ page }) => {
    await page.setViewportSize({ width: compact ? 390 : 1280, height: 800 });
    await openWithStats(page, [{ name: 'test', online4: true, custom: 'first=pending;down=failed;local=0ms;old=0;normal=35' }]);
    await page.locator('#navTabs button[data-tab="monitors"]').click();
    const items = page.locator(compact ? '#monitorsCards .mon-item' : '#monitorsBody .mon-item');
    await expect(items.locator('.ms')).toHaveText(['待探测', '连接失败', '<1ms', '状态未知', '35ms']);
    for (const [index, count] of [0, 0, 5, 0, 4].entries()) {
      await expect(items.nth(index).locator('.b.on')).toHaveCount(count);
    }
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
    const offlineBox = await offlineIcon.boundingBox();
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
      const labelBox = await name.boundingBox();
      const iconBox = await icon.boundingBox();
      expect(iconBox.width).toBe(offlineBox.width);
      expect(iconBox.height).toBe(offlineBox.height);
      await expect(icon).toHaveCSS('stroke-width', offlineStroke);
      await expect(icon).toHaveCSS('fill', 'none');
      const gap = iconBox.x - (labelBox.x + labelBox.width);
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThanOrEqual(16);
      expect(iconBox.y + iconBox.height / 2).toBeGreaterThan(labelBox.y);
      expect(iconBox.y + iconBox.height / 2).toBeLessThan(labelBox.y + labelBox.height);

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

test('monitor results preserve delimiters and still accept legacy readings', async ({ page }) => {
  await openWithStats(page, [
    { name: 'old', online4: true, custom: 'payments;asia=0ms;backup=32' },
    { name: 'new', online4: true, custom: 'a=12;b=3', monitor_results: [['a=12;b', '3']] }
  ]);
  await page.locator('#navTabs button[data-tab="monitors"]').click();
  await expect(page.locator('#monitorsBody .mon-item .name')).toHaveText(['payments;asia', 'backup', 'a=12;b']);
  await expect(page.locator('#monitorsBody .mon-item .ms')).toHaveText(['<1ms', '32ms', '3ms']);
});
