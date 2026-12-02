const { test, expect } = require('@playwright/test');

async function selectText(page, locator) {
  await locator.scrollIntoViewIfNeeded();
  const bounds = await locator.evaluate(el => {
    const text = document.createRange();
    text.selectNodeContents(el);
    const rect = text.getBoundingClientRect();
    return { left: rect.left, right: rect.right, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(bounds.left + 0.5, bounds.y);
  await page.mouse.down();
  await page.mouse.move(bounds.right - 0.5, bounds.y, { steps: 8 });
  await page.mouse.up();
  return page.evaluate(() => window.getSelection().toString());
}

for (const width of [1280, 390]) {
  test(`copying a certificate expiry survives live updates at ${width}px`, async ({ page }) => {
    const time = '2026-12-09 06:10:42';
    const cert = { name: 'site', domain: 'example.test', port: 443, expire_ts: Date.parse(time.replace(' ', 'T') + 'Z') / 1000, expire_days: 8 };
    const snapshot = { updated: '1796173200', servers: [], sslcerts: [cert] };
    await page.route('**/json/stats.json*', route => route.fulfill({ json: snapshot }));
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: '证书', exact: true }).click();
    expect(await selectText(page, page.getByText(time, { exact: true }))).toBe(time);
    await page.evaluate(() => fetchData());
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(time);

    cert.expire_days = 7;
    await expect(page.getByText('将到期', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection().toString())).toBe(time);
  });
}

test('selected service node text survives updates and live latency sorting', async ({ page }) => {
  const servers = [
    { name: 'Singapore', location: 'SG', online4: true, custom: 'TCP=30' },
    { name: 'Tokyo', location: 'JP', online4: true, custom: 'TCP=40' }
  ];
  await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers } }));
  await page.goto('/');
  await page.getByRole('button', { name: '服务', exact: true }).click();
  await page.getByRole('button', { name: 'TCP', exact: true }).click();
  const tokyo = page.getByRole('rowheader', { name: 'Tokyo', exact: true });
  await tokyo.evaluate(el => {
    const text = el.firstChild;
    window.getSelection().setBaseAndExtent(text, 0, text, text.length);
  });
  expect(await page.evaluate(() => window.getSelection().toString())).toBe('Tokyo');
  for (const latency of [31, 50]) {
    servers[0].custom = 'TCP=' + latency;
    await expect(page.locator('#smList tbody')).toContainText(latency + ' ms');
    expect(await page.evaluate(() => window.getSelection().toString())).toBe('Tokyo');
  }
  await expect(page.locator('#smList tbody th')).toHaveText(['Tokyo', 'Singapore']);
});
