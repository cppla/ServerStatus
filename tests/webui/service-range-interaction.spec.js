const { test, expect } = require('@playwright/test');

async function openServices(page, width) {
  const regions = ['SG', 'JP', 'US', 'KR', 'CN', 'MY', 'GB', 'HK'];
  const servers = Array.from({length:69}, (_, i) => ({
    name:'node-' + i, location:regions[i % regions.length], online4:true,
    custom:'联通=' + (i < 5 ? 88 : 40) + ';移动=40;电信=' + (i < 5 ? 61 : 40)
  }));
  await page.setViewportSize({width, height:width === 390 ? 844 : 720});
  await page.route('**/json/stats.json*', route => route.fulfill({json:{servers}}));
  await page.goto('/');
  await page.getByRole('button', {name:'服务', exact:true}).click();
}

for (const width of [390, 715, 1280]) {
  test(`short histogram bars keep their own hit targets above a draggable slider at ${width}px`, async ({ page }) => {
    await openServices(page, width);
    const range = page.locator('[data-range-value]');
    await expect(range).toHaveText('20 – 80 ms');
    // Test both the selected interval's drag surface and the rest of the track.
    for (const bucket of [13, 18]) {
      const bin = page.locator(`[data-bucket="${bucket}"]`);
      await expect(bin).toHaveAttribute('data-count', '5');
      const bar = bin.locator('.smr-all');
      await bar.scrollIntoViewIfNeeded();
      const box = await bar.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const hit = await page.evaluate(({x, y}) =>
        document.elementFromPoint(x, y)?.closest('[data-bucket]')?.dataset.bucket, {x, y});
      expect(hit).toBe(String(bucket));
      await page.mouse.click(x, y);
      await expect(range).toHaveText('20 – 80 ms');
    }
    const rail = await page.locator('.smr-rail').boundingBox();
    const x = ms => rail.x + rail.width * ms / 301;
    const y = rail.y + rail.height / 2;
    await page.mouse.move(x(80), y);
    await page.mouse.down();
    await page.mouse.move(x(150), y);
    await page.mouse.up();
    await expect(page.locator('[data-bound=high]')).toHaveValue('150');
    await page.mouse.move(x(85), y);
    await page.mouse.down();
    await page.mouse.move(x(115), y);
    await page.mouse.up();
    await expect(range).toHaveText('50 – 180 ms');
  });
}

for (const width of [390, 1280]) {
  test(`backward keyboard navigation keeps service controls below the sticky navigation at ${width}px`, async ({ page }) => {
    await openServices(page, width);
    await page.locator('.smr-reset').click();
    for (let i = 0; i < 50; i++) {
      await page.keyboard.press('Tab');
      if (await page.evaluate(() => document.activeElement.matches('footer a'))) break;
    }
    await expect(page.locator('footer a')).toBeFocused();
    for (let i = 0; i < 50; i++) {
      await page.keyboard.press('Shift+Tab');
      const state = await page.evaluate(() => {
        const el = document.activeElement;
        const visible = el.matches('[data-bound]') ? document.querySelector('.smr-thumb-' + el.dataset.bound) : el;
        return { label:el.getAttribute('aria-label') || el.textContent, reset:el.matches('.smr-reset'),
          top:visible.getBoundingClientRect().top, headerBottom:document.querySelector('.topbar').getBoundingClientRect().bottom };
      });
      expect(state.top, state.label).toBeGreaterThanOrEqual(state.headerBottom);
      if (state.reset) break;
    }
    await expect(page.locator('.smr-reset')).toBeFocused();
  });
}
