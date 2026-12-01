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
  const server = { name: 'capacity', online4: true, memory_total: 8388608, hdd_total: 10240, hdd_incomplete: true };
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

test('monitor results preserve delimiters and still accept legacy readings', async ({ page }) => {
  await openWithStats(page, [
    { name: 'old', online4: true, custom: 'payments;asia=0ms;backup=32' },
    { name: 'new', online4: true, custom: 'a=12;b=3', monitor_results: [['a=12;b', '3']] }
  ]);
  await page.locator('#navTabs button[data-tab="monitors"]').click();
  await expect(page.locator('#monitorsBody .mon-item .name')).toHaveText(['payments;asia', 'backup', 'a=12;b']);
  await expect(page.locator('#monitorsBody .mon-item .ms')).toHaveText(['<1ms', '32ms', '3ms']);
});
