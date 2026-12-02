const { test, expect } = require('@playwright/test');

const regions = ['SG', 'JP', 'US', 'KR', 'CN', 'MY', 'GB', 'HK'];
const sampleServers = Array.from({length:69}, (_, i) => ({
  name:'node-' + i, location:regions[i % regions.length], online4:true,
  custom:'联通=' + (i < 5 ? 88 : 40) + ';移动=40;电信=' + (i < 5 ? 61 : 40)
}));

async function openServices(page, width, servers = sampleServers) {
  await page.setViewportSize({width, height:width === 390 ? 844 : 720});
  await page.route('**/json/stats.json*', route => route.fulfill({json:{servers}}));
  await page.goto('/');
  await page.getByRole('button', {name:'服务', exact:true}).click();
}

async function railColors(page, positions) {
  const png = await page.locator('.smr-rail').screenshot({ scale: 'css' });
  return page.evaluate(async ({ png, positions }) => {
    const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return positions.map(ms => {
      const x = Math.floor(ms / 301 * bitmap.width);
      const [r, g, b] = context.getImageData(x, Math.floor(bitmap.height / 2), 1, 1).data;
      return `rgb(${r}, ${g}, ${b})`;
    });
  }, {png:png.toString('base64'), positions});
}

test('range uses the same absolute latency colors as readings and legend in both themes', async ({ page }) => {
  const boundaries = [
    [0, 'deep-green'], [10, 'deep-green'], [11, 'green'], [50, 'green'], [51, 'lime'],
    [100, 'lime'], [101, 'amber'], [200, 'amber'], [201, 'ochre'], [301, 'ochre']
  ];
  const servers = boundaries.map(([ms]) => ({
    name:`node-${ms}`, location:'SG', online4:true, custom:`电信=${ms}ms`
  }));
  await openServices(page, 1280, servers);
  const lower = page.getByRole('slider', {name:'延迟下限'});
  const upper = page.getByRole('slider', {name:'延迟上限'});
  const rail = await page.locator('.smr-rail').boundingBox();
  for (const ms of [10, 50, 100, 200]) {
    const [left, right] = await Promise.all([ms / 5, ms / 5 + 1].map(bucket =>
      page.locator(`[data-bucket="${bucket}"] rect:last-child`).boundingBox()));
    const gapCenter = (left.x + left.width + right.x) / 2;
    const railPosition = rail.x + rail.width * ms / 301;
    expect(Math.abs(gapCenter - railPosition), `${ms} ms color boundary`).toBeLessThanOrEqual(1);
  }
  let darkPalette;
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') {
      await page.locator('#themeToggle').click();
      await expect(page.locator('body')).toHaveClass(/\blight\b/);
    }
    const palette = await page.locator('#smLatencyLegend [data-latency-band]:not([data-latency-band=none])')
      .evaluateAll(items => Object.fromEntries(items.map(item =>
        [item.dataset.latencyBand, getComputedStyle(item, '::before').backgroundColor])));
    expect(new Set(Object.values(palette)).size).toBe(5);
    if (theme === 'dark') darkPalette = palette;
    else expect(palette).toEqual(darkPalette);

    await expect(page.locator('#smList .sml-hit')).toHaveCount(boundaries.length);
    for (const [ms, band] of boundaries) {
      const reading = page.getByRole('row').filter({has:page.getByRole('rowheader', {name:`node-${ms}`, exact:true})})
        .locator('.sml-hit .sml-measure');
      expect(await reading.evaluate(el => getComputedStyle(el, '::before').backgroundColor)).toBe(palette[band]);
      const bucket = page.locator(`[data-bucket="${Math.ceil(ms / 5)}"]`);
      await expect(bucket).toHaveAttribute('data-selected', '1');
      await expect(bucket.locator('rect:last-child')).toHaveCSS('fill', palette[band]);
    }
    expect(await railColors(page, [7, 35, 75, 150, 230])).toEqual([
      palette['deep-green'], palette.green, palette.lime, palette.amber, palette.ochre
    ]);
    await lower.fill('20');
    await upper.fill('250');
    const narrowed = await railColors(page, [7, 35, 75, 150, 230, 280]);
    expect(narrowed.slice(1, -1)).toEqual([palette.green, palette.lime, palette.amber, palette.ochre]);
    expect(narrowed[0]).not.toBe(palette['deep-green']);
    expect(narrowed.at(-1)).not.toBe(palette.ochre);
    await page.locator('.smr-reset').click();
    for (const [ms, band] of boundaries) {
      await upper.fill(String(ms));
      await lower.fill(String(ms));
      await expect(page.locator('.smr-thumb-low')).toHaveCSS('background-color', palette[band]);
      await expect(page.locator('.smr-thumb-high')).toHaveCSS('background-color', palette[band]);
    }
    await page.locator('.smr-reset').click();
  }
});

for (const width of [390, 715, 1280]) {
  test(`short histogram bars keep their own hit targets above a draggable slider at ${width}px`, async ({ page }) => {
    await openServices(page, width);
    const range = page.locator('[data-range-value]');
    await expect(range).toHaveText('全部延迟');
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
      await expect(range).toHaveText('全部延迟');
    }
    const rail = await page.locator('.smr-rail').boundingBox();
    const x = ms => rail.x + rail.width * ms / 301;
    const y = rail.y + rail.height / 2;
    await page.mouse.click(x(75), y);
    await expect(range).toHaveText('≥75 ms');
    // Drags starting inside the selection move only the nearer endpoint.
    await page.mouse.move(x(205), y);
    await page.mouse.down();
    await page.mouse.move(x(230), y);
    await page.mouse.up();
    await expect(range).toHaveText('75 – 230 ms');
    await page.mouse.move(x(115), y);
    await page.mouse.down();
    await page.mouse.move(x(135), y);
    await page.mouse.up();
    await expect(range).toHaveText('135 – 230 ms');
  });
}

for (const width of [960, 1280]) {
  test(`mouse can adjust each handle of a narrow or collapsed interval at ${width}px`, async ({ page }) => {
    await openServices(page, width);
    await page.getByRole('slider', { name: '延迟下限' }).fill('20');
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
    await drag(28, 72);
    await expect(range).toHaveText('20 – 72 ms');
    await drag(20, 30);
    await expect(range).toHaveText('30 – 72 ms');
    await drag(30, 90);
    await expect(range).toHaveText('72 ms');
    await drag(72, 50);
    await expect(range).toHaveText('50 – 72 ms');
    await drag(50, 90);
    await expect(range).toHaveText('72 ms');
    await drag(72, 90);
    await expect(range).toHaveText('72 – 90 ms');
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
    async function drag(from, to, y = centerY) {
      for (const [type, point] of [['touchStart', from], ['touchMove', to], ['touchEnd', null]]) {
        await input.send('Input.dispatchTouchEvent', { type, touchPoints: point === null ? [] : [{ x:point, y }] });
      }
    }

    // Start on the inside edge of the upper handle's finger target.
    await expect(range).toHaveText('全部延迟');
    await drag(x(301) - 17, x(110) - 17, centerY - 15);
    await expect(lower).toHaveValue('0');
    await expect(upper).toHaveValue('110');
    await drag(x(0), x(70));
    await expect(range).toHaveText('70 – 110 ms');
    await expect(page.locator('#smHitStats')).toContainText('命中 5 个节点');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(5);

    await page.getByRole('button', { name: '重置', exact: true }).tap();
    await expect(range).toHaveText('全部延迟');
    await expect(lower).toHaveValue('0');
    await expect(upper).toHaveValue('301');
    await expect(page.locator('#smHitStats')).toContainText('命中 69 个节点');
    await expect(page.locator('#smGeo [data-region=SG]')).toHaveAttribute('data-hits', '9');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(69 * 3);
    await expect(page.locator('[data-bucket="18"]')).toHaveAttribute('data-selected', '5');
    await expect(page.locator('[data-bucket="13"]')).toHaveAttribute('data-selected', '5');

    await drag(x(75), x(110));
    await expect(lower).toHaveValue('110');
    await expect(upper).toHaveValue('301');
    await expect(page.locator('#smHitStats')).toContainText('命中 0 个节点');
    await expect(page.locator('#smList .sml-hit')).toHaveCount(0);
    await expect(page.locator('[data-bucket="18"]')).toHaveAttribute('data-selected', '0');
  });
});
