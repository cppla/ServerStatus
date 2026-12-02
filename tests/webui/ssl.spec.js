const { test, expect } = require('@playwright/test');

const statsURL = /\/json\/stats\.json(?:\?|$)/;
const error = 'lookup "example.test": <img src=x onerror="alert(1)"> & offline';
const certificate = {
  name: 'certificate', domain: 'example.test', port: 443,
  expire_ts: 2_000_000_000, expire_days: 30, mismatch: false
};

test('long certificate names and domains wrap within their mobile columns', async ({ page }) => {
  const domain = 'certificatevalidation.monitoring.example.com';
  await page.route(statsURL, route => route.fulfill({ json: {
    servers: [], sslcerts: [{ ...certificate, name: domain, domain }]
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: '证书', exact: true }).click();
  const card = page.locator('#sslCards .card');
  await expect(card).toBeVisible();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const label of [card.locator('.card-title'), card.getByText('域名', { exact: true }).locator('+ span')]) {
      await expect(label).toHaveText(domain);
      const fits = await label.evaluate(el => {
        const text = document.createRange();
        text.selectNodeContents(el);
        const bounds = el.getBoundingClientRect();
        return [...text.getClientRects()].every(line => line.right <= bounds.right + 1);
      });
      expect(fits, `certificate text fits at ${width}px`).toBe(true);
    }
    await expect(card.getByText('443', { exact: true })).toBeInViewport();
    await expect(card.getByText('2033-05-18 03:33:20', { exact: true })).toBeInViewport();
  }
});

for (const compact of [false, true]) {
  test.describe(compact ? 'SSL cards' : 'SSL table', () => {
    test.use({ viewport: compact ? { width: 390, height: 844 } : { width: 1280, height: 800 }, timezoneId: 'Asia/Shanghai' });

    const items = page => page.locator(compact ? '#sslCards .card' : '#sslBody tr');
    const badge = item => item.locator(compact ? '.card-header .badge' : 'td:last-child .badge');
    const remaining = item => compact ? item.getByText('剩余', { exact: true }).locator('+ span') : item.locator('td:nth-child(5)');
    const expiry = item => compact ? item.getByText('到期（UTC）', { exact: true }).locator('+ span') : item.locator('td:nth-child(6)');
    const risk = page => page.locator('#overviewCards .overview-card', { hasText: '证书风险' }).locator('.value');

    async function openSSL(page, getCertificates) {
      await page.route(statsURL, route => route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ updated: String(Math.floor(Date.now() / 1000)), servers: [], sslcerts: getCertificates() })
      }));
      await page.goto('/');
      await page.locator('#navTabs button[data-tab="ssl"]').click();
    }

    test('errors, pending checks and expiry states agree with the overview', async ({ page }) => {
      const cases = [
        { name: 'healthy', expire_days: 8, status: '正常', cls: 'ok' },
        { name: 'failed-stale', error, mismatch: true, status: '检测失败', cls: 'err', unknown: true },
        { name: 'failed-empty', error, expire_ts: 0, expire_days: 0, status: '检测失败', cls: 'err', unknown: true },
        { name: 'pending', expire_ts: 0, expire_days: 0, status: '待检测', cls: 'warn', unknown: true },
        { name: 'expired', expire_ts: Math.floor(Date.now() / 1000) - 1, expire_days: 0, status: '已过期', cls: 'err' },
        { name: 'last-hours', expire_ts: Math.floor(Date.now() / 1000) + 12 * 3600, expire_days: 0, status: '将到期', cls: 'warn' },
        { name: 'mismatch', mismatch: true, status: '域名不匹配', cls: 'err' },
        { name: 'expiring', expire_days: 7, status: '将到期', cls: 'warn' }
      ];
      await openSSL(page, () => cases.map(({ status, cls, unknown, ...fields }) => ({ ...certificate, ...fields })));
      await expect(items(page)).toHaveCount(cases.length);
      await expect(risk(page)).toHaveText('7');
      for (const entry of cases) {
        const item = items(page).filter({ hasText: entry.name });
        await expect(badge(item)).toHaveText(entry.status);
        await expect(badge(item)).toHaveClass(`badge ${entry.cls}`);
        await expect(item).toHaveClass(entry.cls === 'ok' ? (compact ? 'card' : '') :
          `${compact ? 'card ' : ''}alert-${entry.cls === 'err' ? 'critical' : 'warning'}`);
        if (entry.unknown) {
          await expect(remaining(item)).toHaveText('-');
          await expect(expiry(item)).toHaveText('-');
        }
        if (entry.error) {
          await expect(badge(item)).toHaveAttribute('title', error);
          await expect(item.locator('img')).toHaveCount(0);
        }
      }
    });

    test('polling updates the issuer, expiry and status after certificate changes', async ({ page }) => {
      let current = { ...certificate, issuer: 'Google Trust Services', issuer_cn: 'WR1' };
      await openSSL(page, () => [current]);
      const item = items(page);
      const issuer = item.locator('.cert-issuer');
      const label = compact ? item.getByText('签发机构', { exact: true }) : page.getByRole('columnheader', { name: '签发机构' });
      await expect(label).toBeVisible();
      await expect(issuer).toHaveText('Google');
      await expect(issuer).not.toHaveAttribute('title');
      await expect(item).not.toContainText('WR1');
      await expect(badge(item)).toHaveText('正常');
      await expect(risk(page)).toHaveText('0');

      current = { ...current, error };
      await expect(badge(item)).toHaveText('检测失败');
      await expect(issuer).toHaveText('—');
      await expect(issuer).not.toHaveAttribute('title');
      await expect(remaining(item)).toHaveText('-');
      await expect(expiry(item)).toHaveText('-');
      await expect(risk(page)).toHaveText('1');

      current = { ...certificate, issuer: "Let's Encrypt", issuer_cn: 'Example "A" & B', expire_ts: 2_100_000_000, expire_days: 90 };
      await expect(badge(item)).toHaveText('正常');
      await expect(issuer).toHaveText("Let's Encrypt");
      await expect(issuer).not.toHaveAttribute('title');
      await expect(badge(item)).toHaveClass('badge ok');
      await expect(badge(item)).toHaveAttribute('title', '');
      await expect(remaining(item)).toHaveText(compact ? '90 天' : '90');
      await expect(expiry(item)).toHaveText('2036-07-18 13:20:00');
      await expect(risk(page)).toHaveText('0');
      await expect(item).not.toHaveClass(/alert-/);
    });

    test('issuer brands support older snapshots, unknown organizations and pending checks', async ({ page }) => {
      await openSSL(page, () => [
        { ...certificate, name: 'legacy', expire_ts: Date.parse('2027-02-02T01:15:48Z') / 1000 },
        { ...certificate, name: 'pending', expire_ts: 0, issuer: 'Old CA' },
        { ...certificate, name: 'observed', mismatch: true, issuer: 'ZeroSSL GmbH', issuer_cn: 'ZeroSSL ECC DV SSL CA 2' },
        { ...certificate, name: 'trustasia', issuer: 'TrustAsia Technologies, Inc.', issuer_cn: 'TrustAsia DV TLS RSA CA 2024' },
        { ...certificate, name: 'common-name-only', issuer_cn: 'ZeroSSL RSA Domain Secure Site CA' },
        { ...certificate, name: 'unrecognized', issuer: 'Example Trust & Co.', issuer_cn: 'Example CA 1' }
      ]);
      const issuers = items(page).locator('.cert-issuer');
      await expect(issuers).toHaveText(['—', '—', 'ZeroSSL', 'TrustAsia', 'ZeroSSL', 'Example Trust & Co.']);
      await expect(items(page).locator('.cert-issuer[title]')).toHaveCount(0);
      await expect(expiry(items(page).filter({ hasText: 'legacy' }))).toHaveText('2027-02-02 01:15:48');
      await expect(badge(items(page).filter({ hasText: 'observed' }))).toHaveText('域名不匹配');
    });
  });
}
