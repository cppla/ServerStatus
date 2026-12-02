const { test, expect } = require('@playwright/test');

const panels = [
  { tab: 'servers', text: 'tablet-node' },
  { tab: 'ssl', text: 'tablet-certificate' }
];

for (const width of [390, 1280]) {
  test(`main tabs keep their own scroll position at ${width}px`, async ({ page }) => {
    const servers = Array.from({ length: 69 }, (_, i) => ({
      name: 'node-' + i, location: ['SG', 'CN', 'US', 'JP'][i % 4], online4: true, custom: 'probe=40'
    }));
    await page.setViewportSize({ width, height: 800 });
    await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers } }));
    await page.goto('/');
    const hosts = page.locator(width <= 700 ? '#serversCards .card' : '#serversBody tr.row-server');
    await expect(hosts).toHaveCount(69);
    await hosts.last().scrollIntoViewIfNeeded();
    const hostY = await page.evaluate(() => window.scrollY);
    expect(hostY).toBeGreaterThan(800);
    await page.getByRole('button', { name: '服务', exact: true }).click();
    await expect(page.locator('#smRange')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.getByRole('button', { name: '主机', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(hostY);
  });
}

test('node labels stay visible when reading the last carrier on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers: [
    { name: 'aws-rent-53-8t', online4: true, location: 'SG',
      monitor_results: [['北京电信', '35'], ['北京移动', '42'], ['北京联通', '54']] }
  ] } }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.getByRole('button', { name: '列表', exact: true }).click();
  const scroller = page.locator('#smList .sml-scroll');
  const name = scroller.getByRole('rowheader', { name: 'aws-rent-53-8t' });
  await expect(name).toBeVisible();
  const start = (await name.boundingBox()).x;
  const lastCarrier = scroller.getByRole('button', { name: '北京联通', exact: true });
  const distance = await scroller.evaluate(el => { el.scrollLeft = el.scrollWidth; return el.scrollLeft; });
  expect(distance).toBeGreaterThan(0);
  await expect(lastCarrier).toBeInViewport({ ratio: 1 });
  expect((await name.boundingBox()).x).toBeCloseTo(start, 0);
  const header = scroller.getByRole('columnheader').first();
  const pinned = await header.boundingBox();
  expect(pinned.x).toBeCloseTo(start, 0);
  const firstCarrier = scroller.getByText('北京电信', { exact: true });
  expect((await firstCarrier.boundingBox()).x).toBeGreaterThanOrEqual(pinned.x + pinned.width - 1);
  await scroller.evaluate(el => { el.scrollLeft = 0; });
  await expect(scroller.getByRole('button', { name: '地区', exact: true })).toBeInViewport({ ratio: 1 });
});

for (const { tab, text } of panels) {
  test(`${tab} keeps records visible across desktop and card widths`, async ({ page }) => {
    await page.route(/\/json\/stats\.json(?:\?|$)/, route => route.fulfill({
      json: {
        updated: String(Math.floor(Date.now() / 1000)),
        servers: [{ name: 'tablet-node', online4: true, custom: 'http-probe=3' }],
        sslcerts: [{ name: 'tablet-certificate', domain: 'example.test', port: 443 }]
      }
    }));
    await page.goto('/');
    await page.locator(`#navTabs button[data-tab="${tab}"]`).click();

    for (const width of [640, 641, 680, 700, 701, 1024, 1100, 1101, 700]) {
      await page.setViewportSize({ width, height: 844 });
      const visible = page.locator(`#${tab}${width <= 700 ? 'Cards' : 'Body'}`);
      await expect(visible.getByText(text), `${tab} at ${width}px`).toBeVisible();
      const hidden = page.locator(`#${tab}${width <= 700 ? 'Table' : 'Cards'}`);
      await expect(hidden).toBeHidden();
    }
  });
}

test('long monitor and region names fit their own columns on phones', async ({ page }) => {
  const location = 'FrankfurtServerraumWestbahnstrasse';
  const target = 'ShanghaiTelecomPrimary';
  await page.route('**/json/stats.json*', route => route.fulfill({
    json: { servers: [{ name: 'node', location, online4: true, monitor_results: [
      [target, '30ms'], ['BeijingUnicomSecondary', '29ms'], ['移动', '60ms']
    ] }] }
  }));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  for (const cell of [
    page.locator('#smRegionHead').getByText(target, { exact: true }),
    page.locator('.sm-region-name').filter({ hasText: location })
  ]) {
    await expect(cell).toBeVisible();
    const overflow = await cell.evaluate(el => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  }
});

test('phone region names stay visible beside the last monitoring target', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const targets = ['北京联通', '北京移动', '北京电信'];
  const snapshot = { monitor_targets: targets, servers: [
    { name: 'jp', location: '🇯🇵', online4: true, custom: '北京电信=35' },
    { name: 'us', location: 'US', online4: false }
  ] };
  await page.route('**/json/stats.json*', route => route.fulfill({ json: snapshot }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  const scroller = page.locator('.sm-regions-scroll');
  const measure = () => scroller.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    const box = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll('.sm-region-grid')];
    return {
      offset: el.scrollLeft,
      namesAtLeft: rows.every(row => Math.abs(row.firstElementChild.getBoundingClientRect().left - box.left) < 1),
      lastColumnVisible: rows.every(row => {
        const cell = row.lastElementChild.getBoundingClientRect();
        return cell.right <= box.right && cell.left >= row.firstElementChild.getBoundingClientRect().right;
      })
    };
  });
  await expect(scroller.getByText('日本', { exact: true })).toBeVisible();
  expect(await measure()).toEqual({ offset: 0, namesAtLeft: true, lastColumnVisible: true });
  targets.push('上海电信', '上海移动', '上海联通');
  await expect(scroller.getByText('上海联通', { exact: true })).toBeVisible();
  const wide = await measure();
  expect(wide.offset).toBeGreaterThan(0);
  expect(wide.namesAtLeft && wide.lastColumnVisible).toBe(true);
});

test('service map and node list stay usable across desktop and phone widths', async ({ page }) => {
  await page.route('**/json/stats.json*', route => route.fulfill({
    json: {
      updated: String(Math.floor(Date.now() / 1000)), sslcerts: [],
      servers: [
        { name: 'tablet-node', location: 'SG', online4: true, custom: 'http-probe=35' },
        { name: 'other-node', location: 'DE', online4: true, custom: 'http-probe=70' },
        { name: 'unmapped-node', location: '私有机房', online4: true, custom: 'http-probe=40' }
      ]
    }
  }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  const map = page.locator('#smGeo');
  const list = page.locator('#smList');
  const navigation = page.locator('#smView');
  await expect(map).toBeVisible();
  await expect(list).toBeHidden();
  await expect(map.getByRole('button', { name: /德国/ })).toHaveAttribute('data-hits', '1');
  await map.getByRole('button', { name: /新加坡/ }).click();
  await expect(list.getByRole('rowheader')).toHaveText(['tablet-node']);
  await expect(list.getByRole('button', { name: 'http-probe', exact: true })).toBeVisible();
  await expect(navigation.getByRole('button', { name: '列表' })).toHaveAttribute('aria-pressed', 'true');
  await expect(map).toBeHidden();
  await page.getByRole('button', { name: '清除新加坡筛选' }).click();
  await expect(list.getByRole('rowheader')).toHaveText(['other-node', 'tablet-node', 'unmapped-node']);
  await expect(list.getByRole('row', { name: /unmapped-node/ })).toContainText('私有机房');

  for (const width of [320, 640, 641, 680, 700, 701, 1024, 1100, 1101, 700]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(list.getByRole('rowheader', { name: 'tablet-node' })).toBeVisible();
    if (width <= 700) {
      await navigation.getByRole('button', { name: '地图' }).click();
      await expect(map).toBeVisible();
      await expect(list).toBeHidden();
      await navigation.getByRole('button', { name: '列表' }).click();
    } else {
      await expect(map).toBeVisible();
      await expect(navigation).toBeHidden();
    }
    await expect(list.getByRole('button', { name: 'http-probe', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test('selecting a region in phone landscape brings the first node into view', async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  const servers = Array.from({ length: 12 }, (_, i) => ({
    name: 'sg-' + (i + 1), location: 'SG', online4: true, custom: 'probe=40'
  }));
  await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers } }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.locator('#smGeo').getByRole('button', { name: /新加坡/ }).click();
  const title = page.getByRole('heading', { name: '节点明细' });
  await expect(title).toBeFocused();
  const header = await page.locator('.topbar').boundingBox();
  const heading = await title.boundingBox();
  expect(heading.y).toBeGreaterThanOrEqual(header.y + header.height);
  await expect(page.getByRole('rowheader', { name: 'sg-1', exact: true })).toBeInViewport({ ratio: 1 });
});

test('lifting or cancelling a second touch preserves the active latency drag', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const input = await page.context().newCDPSession(page);
  await input.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  const lower = page.getByRole('slider', { name: '延迟下限' });
  await lower.press('Home');
  await page.getByRole('slider', { name: '延迟上限' }).press('End');
  const rail = await page.locator('.smr-rail').boundingBox();
  const touch = (type, id, ms) => input.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: [{ id, x: rail.x + rail.width * ms / 301, y: rail.y + rail.height / 2 }]
  });

  await touch('touchStart', 1, 0);
  await touch('touchMove', 1, 30);
  await expect(lower).toHaveValue('30');
  await touch('touchStart', 2, 250);
  await touch('touchMove', 2, 245);
  await touch('touchEnd', 2, 245);
  await touch('touchMove', 1, 50);
  await expect(lower).toHaveValue('50');

  // CDP can cancel all touches together. Dispatch cancellation for this contact alone.
  await page.locator('[data-range-track]').evaluate(track => track.addEventListener('pointerdown', event => {
    event.target.dispatchEvent(new PointerEvent('pointercancel', {
      pointerId: event.pointerId, pointerType: 'touch', bubbles: true
    }));
  }, { once: true }));
  await touch('touchStart', 3, 250);
  await touch('touchMove', 1, 80);
  await expect(lower).toHaveValue('80');
  await touch('touchEnd', 3, 250);
  await touch('touchEnd', 1, 80);
  await expect(page.getByRole('slider', { name: '延迟上限' })).toHaveValue('301');
});
