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

for (const width of [960, 1280]) {
  test(`mouse can pan a narrow interval and still adjust each handle at ${width}px`, async ({ page }) => {
    await openServices(page, width);
    const upper = page.getByRole('slider', { name: '延迟上限' });
    await upper.press('Home');
    for (let i = 0; i < 8; i++) await upper.press('ArrowRight');
    const range = page.locator('[data-range-value]');
    await expect(range).toHaveText('20 – 28 ms');
    const rail = await page.locator('.smr-rail').boundingBox();
    const x = ms => rail.x + rail.width * ms / 301;
    const y = rail.y + rail.height / 2;
    async function drag(from, to) {
      await page.mouse.move(x(from), y);
      await page.mouse.down();
      await page.mouse.move(x(to), y);
      await page.mouse.up();
    }
    const cursors = await page.evaluate(({xs, y}) => xs.map(x => {
      const hit = document.elementFromPoint(x, y);
      return getComputedStyle(hit, hit.matches('.smr-fill') ? '::after' : null).cursor;
    }), {xs:[x(20), x(24), x(28)], y});
    expect(cursors).toEqual(['pointer', 'grab', 'pointer']);
    await drag(24, 64);
    await expect(range).toHaveText('60 – 68 ms');
    await drag(68, 72);
    await expect(range).toHaveText('60 – 72 ms');
    await drag(60, 55);
    await expect(range).toHaveText('55 – 72 ms');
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

test.describe('mobile touch range', () => {
  test.use({ isMobile: true, hasTouch: true });

  test('fingers can grab either handle and narrow the range again after reset', async ({ page }) => {
    await openServices(page, 390);
    const lower = page.getByRole('slider', { name: '延迟下限' });
    const upper = page.getByRole('slider', { name: '延迟上限' });
    const range = page.locator('[data-range-value]');
    const rail = page.locator('.smr-rail');
    await rail.scrollIntoViewIfNeeded();
    const box = await rail.boundingBox();
    const x = ms => box.x + box.width * ms / 301;
    const centerY = box.y + box.height / 2;
    const input = await page.context().newCDPSession(page);
    // Use the same touch stream for the drags and the single tap between them.
    async function touch(type, x, y) {
      await input.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    }
    async function drag(from, to, y = centerY) {
      await touch('touchStart', from, y);
      await touch('touchMove', to, y);
      await touch('touchEnd');
    }

    // Start on the inside edge of the upper handle's finger target.
    await drag(x(80) - 17, x(110) - 17, centerY - 15);
    await expect(lower).toHaveValue('20');
    await expect(upper).toHaveValue('110');
    await drag(x(20), x(70));
    await expect(range).toHaveText('70 – 110 ms');
    await expect(page.locator('#smHitStats')).toContainText('命中 5 个节点');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(5);

    const reset = page.getByRole('button', { name: '重置', exact: true });
    await reset.scrollIntoViewIfNeeded();
    const button = await reset.boundingBox();
    await touch('touchStart', button.x + button.width / 2, button.y + button.height / 2);
    await touch('touchEnd');
    await expect(range).toHaveText('20 – 80 ms');
    await expect(lower).toHaveValue('20');
    await expect(upper).toHaveValue('80');
    await expect(page.locator('#smHitStats')).toContainText('命中 69 个节点');
    await expect(page.locator('#smGeo [data-region=SG]')).toHaveAttribute('data-hits', '9');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(69 * 3 - 5);
    await expect(page.locator('[data-bucket="18"]')).toHaveAttribute('data-selected', '0');
    await expect(page.locator('[data-bucket="13"]')).toHaveAttribute('data-selected', '5');

    await drag(x(20), x(50));
    await drag(x(65), x(75));
    await expect(range).toHaveText('60 – 90 ms');
    await drag(x(60), x(0));
    await drag(x(90), x(301));
    await expect(range).toHaveText('全部延迟');
    // A full-width interval cannot pan; dragging its interior should narrow it.
    await drag(x(75), x(110));
    await expect(lower).toHaveValue('110');
    await expect(upper).toHaveValue('301');
    await expect(page.locator('#smHitStats')).toContainText('命中 0 个节点');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(0);
    await expect(page.locator('[data-bucket="18"]')).toHaveAttribute('data-selected', '0');
  });
});
