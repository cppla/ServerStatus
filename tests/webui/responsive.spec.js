const { test, expect } = require('@playwright/test');

const panels = [
  { tab: 'servers', text: 'tablet-node' },
  { tab: 'ssl', text: 'tablet-certificate' }
];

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

test('lifting or cancelling a second touch preserves the active latency drag', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const input = await page.context().newCDPSession(page);
  await input.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.getByRole('button', { name: '重置', exact: true }).click();
  const lower = page.getByRole('slider', { name: '延迟下限' });
  const rail = await page.locator('.smr-rail').boundingBox();
  const touch = (type, id, ms) => input.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: [{ id, x: rail.x + rail.width * (ms - 1) / 299, y: rail.y + rail.height / 2 }]
  });

  await touch('touchStart', 1, 1);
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
  await expect(page.getByRole('slider', { name: '延迟上限' })).toHaveValue('300');
});
