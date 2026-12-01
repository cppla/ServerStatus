const { test, expect } = require('@playwright/test');

const panels = [
  { tab: 'servers', text: 'tablet-node' },
  { tab: 'monitors', text: 'http-probe' },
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
