const { test, expect } = require('@playwright/test');

async function openServiceMap(page, servers) {
  await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers } }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
}

for (const width of [390, 1280]) {
  test(`region list keeps usable keyboard focus when a snapshot changes at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    const servers = [
      { name: 'Singapore', location: 'SG', online4: true, custom: 'probe=30' },
      { name: 'Japan', location: 'JP', online4: true, custom: 'probe=40' }
    ];
    await openServiceMap(page, servers);
    const sg = page.locator('#smRegions [data-region=SG]');
    const jp = page.locator('#smRegions [data-region=JP]');
    const reset = page.getByRole('button', { name: '重置', exact: true });
    await page.getByRole('slider', { name: '延迟上限' }).press('ArrowLeft');
    await sg.focus();
    servers[0].custom = 'probe=31';
    await page.evaluate(() => fetchData());
    await expect(sg).toBeFocused();

    servers[0].custom = 'probe=80';
    await page.evaluate(() => fetchData());
    await expect(sg).toBeDisabled();
    await expect(jp).toBeFocused();
    servers.pop();
    await page.evaluate(() => fetchData());
    await expect(reset).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sg).toBeEnabled();
  });
}

test('map hover details stay readable across refreshes and Escape dismisses them without moving focus', async ({ page }) => {
  const servers = [{ name: 'Singapore', location: 'SG', online4: true, custom: 'probe=30' }];
  await openServiceMap(page, servers);
  const dot = page.locator('#smGeo [data-region=SG] .smgeo-dot');
  const tip = page.getByRole('tooltip');
  const services = page.getByRole('button', { name: '服务', exact: true });
  await dot.hover();
  await expect(tip).toContainText('30 ms');
  await page.keyboard.press('Escape');
  await expect(tip).toBeHidden();
  await expect(services).toBeFocused();

  await services.hover();
  await dot.hover();
  await tip.hover();
  servers[0].custom = 'probe=42';
  await page.evaluate(() => fetchData());
  await expect(tip).toContainText('42 ms');
  await services.hover();
  await expect(tip).toBeHidden();
});

test('a tooltip near the lower map corner leaves its marker clickable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 840 });
  const servers = [
    { name: 'South Georgia', location: 'GS', online4: true, custom: 'probe=30' },
    { name: 'Antarctica', location: 'AQ', online4: true, custom: 'probe=40' }
  ];
  await openServiceMap(page, servers);
  const dot = page.locator('#smGeo [data-region=GS] .smgeo-dot');
  await dot.hover();
  await expect(page.getByRole('tooltip')).toBeVisible();
  await dot.click();
  await expect(page.getByRole('rowheader', { name: 'South Georgia' })).toBeVisible();
});

test('a region can be selected when readings refresh between press and release', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 840 });
  const servers = [
    { name: 'Singapore', location: 'SG', online4: true, custom: 'probe=30' },
    { name: 'Japan', location: 'JP', online4: true, custom: 'probe=40' }
  ];
  await openServiceMap(page, servers);
  const sg = page.locator('#smRegions [data-region=SG]');
  const reading = sg.locator('.sm-reading');
  await reading.hover();
  await page.mouse.down();
  servers[0].custom = 'probe=31';
  await expect(reading).toHaveText('31');
  await page.mouse.up();
  await expect(sg).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#smList tbody th')).toHaveText(['Singapore']);

  await sg.focus();
  await page.keyboard.down('Space');
  servers.push({ ...servers[0], name: 'Singapore 2', custom: 'probe=33' });
  await expect(reading).toHaveText('32');
  await expect(page.locator('#smRegions button').first()).toHaveAttribute('data-region', 'SG');
  await expect(sg).toBeFocused();
  await page.keyboard.up('Space');
  await expect(sg).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#smList tbody th')).toHaveText(['Japan', 'Singapore', 'Singapore 2']);
});

test.describe('mobile service map', () => {
  test.use({ viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true });

  test('map medians keep the same colors as matching node readings after rotation', async ({ page }) => {
    await openServiceMap(page, [
      { name:'singapore', location:'SG', online4:true, custom:'联通=8;移动=65;电信=120' },
      { name:'japan', location:'JP', online4:true, custom:'联通=failed;移动=65;电信=120' }
    ]);
    await page.getByRole('slider', { name:'延迟下限' }).press('Home');
    await page.getByRole('slider', { name:'延迟上限' }).press('End');
    const mapValues = page.locator('#smRegions [data-region=SG] .sm-reading');
    const unavailable = page.locator('#smRegions [data-region=JP] .sm-reading').first();
    await expect(mapValues).toHaveText(['8', '65', '120']);
    await expect(unavailable).toHaveText('—');
    const backgrounds = cells => cells.evaluateAll(items => items.map(el => getComputedStyle(el).backgroundColor));
    const mapColors = await backgrounds(mapValues);
    const [emptyColor] = await backgrounds(unavailable);
    expect(emptyColor).toBe('rgba(0, 0, 0, 0)');
    expect(new Set(mapColors).size).toBe(3);
    expect(mapColors).not.toContain(emptyColor);

    await page.getByRole('button', { name:'列表', exact:true }).tap();
    const row = page.getByRole('row').filter({ has:page.getByRole('rowheader', { name:'singapore' }) });
    const listValues = row.locator('.sml-measure');
    await expect(listValues).toHaveText(['8 ms', '65 ms', '120 ms']);
    expect(await backgrounds(listValues)).toEqual(mapColors);

    await page.setViewportSize({ width:844, height:390 });
    await expect(mapValues.first()).toBeVisible();
    await expect(listValues.first()).toBeVisible();
    expect(await backgrounds(mapValues)).toEqual(mapColors);
    expect(await backgrounds(listValues)).toEqual(mapColors);
    await expect(unavailable).toHaveCSS('background-color', emptyColor);
  });

  test('returning to the portrait list releases an open map picker', async ({ page }) => {
    const servers = ['SG', 'BE', 'DE'].map(location => ({ name: location, location, online4: true, custom: 'probe=30' }));
    await openServiceMap(page, servers);
    const listView = page.locator('#smView [data-view=list]');
    await listView.tap();
    await page.setViewportSize({ width: 844, height: 390 });
    await page.locator('#smGeo .smgeo-cluster').tap();
    const picker = page.locator('.smgeo-region-picker');
    await expect(picker).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(picker).not.toHaveAttribute('open', '');
    await expect(listView).toBeFocused();
    await page.locator('#smView [data-view=map]').tap();
    await expect(page.locator('#smMapCard')).toBeVisible();
    await page.getByRole('button', { name: '主机', exact: true }).tap();
    await expect(page.locator('#panel-servers')).toBeVisible();
  });
});
