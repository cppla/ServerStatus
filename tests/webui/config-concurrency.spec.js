const { test, expect } = require('@playwright/test');

test('stale monitor forms cannot edit or delete a different monitor', async ({ browser, request }) => {
  const headers = { Authorization: 'Bearer test-token' };
  const names = ['alpha', 'bravo', 'charlie'];
  const pages = [];
  try {
    for (const name of names) {
      const response = await request.post('/api/monitors', { headers, data: { name, host: 'localhost:80', type: 'tcp' } });
      expect(response.status()).toBe(201);
    }
    for (const name of ['alpha', 'bravo']) {
      const page = await browser.newPage();
      pages.push(page);
      await page.addInitScript(() => localStorage.setItem('serverstatusAdminToken', 'test-token'));
      await page.goto('/');
      await page.locator('#navTabs button[data-tab="config"]').click();
      await expect(page.locator('#adminStatus')).toContainText('已连接管理 API');
      await page.locator('#configTypeTabs button[data-type="monitors"]').click();
      await page.locator('#configItemList').getByText(name, { exact: true }).click();
    }
    const [a, b] = pages;
    async function remove(page, name) {
      page.once('dialog', async dialog => {
        expect(dialog.message()).toContain(name);
        await dialog.accept();
      });
      const response = page.waitForResponse(r => r.request().method() === 'DELETE');
      await page.locator('#deleteConfigItemBtn').click();
      return (await response).status();
    }
    expect(await remove(a, 'alpha')).toBe(200);
    const host = b.locator('#configForm [name="host"]');
    await host.fill('localhost:99');
    await b.locator('#navTabs [data-tab=ssl]').click();
    await b.locator('#navTabs [data-tab=config]').click();
    await expect(b.locator('#configEditorTitle')).toHaveText('编辑监测');
    await expect(host).toHaveValue('localhost:99');
    expect(await remove(b, 'bravo')).toBe(412);
    await expect(b.locator('#adminStatus')).toContainText('请刷新配置');
    const save = b.waitForResponse(r => r.request().method() === 'PUT');
    await b.locator('#configForm button[type="submit"]').click();
    expect((await save).status()).toBe(412);
    const { monitors } = await (await request.get('/api/monitors', { headers })).json();
    expect(monitors.filter(m => names.includes(m.name)).map(m => [m.name, m.host]))
      .toEqual([['bravo', 'localhost:80'], ['charlie', 'localhost:80']]);
    await b.locator('#refreshConfigBtn').click();
    await expect(b.locator('#deleteConfigItemBtn')).toBeDisabled();
    await b.locator('#configItemList').getByText('bravo', { exact: true }).click();
    expect(await remove(b, 'bravo')).toBe(200);
  } finally {
    for (const page of pages) await page.close();
    for (const name of names) await request.delete('/api/monitors/' + name, { headers });
  }
});

test('keyboard selection opens the editor and drafts survive a stats reload signal on another tab', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('serverstatusAdminToken', 'test-token'));
  await page.goto('/');
  await page.locator('#navTabs [data-tab=config]').click();
  await expect(page.locator('#adminStatus')).toContainText('已连接管理 API');
  const rows = page.locator('#configItemList').getByRole('button');
  const firstName = await rows.first().locator('.name').textContent();
  await page.locator('#configSearch').focus();
  await page.keyboard.press('Tab');
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('#configFields [name=username]')).toBeFocused();
  const name = page.locator('#configFields [name=name]');
  await expect(name).toHaveValue(firstName);

  await page.locator('#addConfigItemBtn').click();
  await name.fill('draft node');
  await page.locator('#configFields [name=disabled]').check();
  await page.locator('#navTabs [data-tab=ssl]').click();
  await page.route('**/json/stats.json*', route => route.fulfill({
    json: { updated: Math.floor(Date.now() / 1000), servers: [], reload: true,
      sslcerts: [{name: 'reload marker', error: 'fixture'}] }
  }));
  await expect(page.locator('#sslBody')).toContainText('reload marker');
  await page.locator('#navTabs [data-tab=config]').click();
  await expect(page.locator('#configEditorTitle')).toHaveText('新增节点');
  await expect(name).toHaveValue('draft node');
  await expect(page.locator('#configFields [name=disabled]')).toBeChecked();
  await page.locator('#refreshConfigBtn').click();
  await expect(name).toHaveValue('');
  await expect(page.locator('#configFields [name=disabled]')).not.toBeChecked();
  await rows.first().focus();
  await page.keyboard.press('Space');
  await expect(name).toHaveValue(firstName);
});

test('a delayed initial config read cannot clear an editor opened after an explicit refresh', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('serverstatusAdminToken', 'test-token'));
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  let reads = 0;
  await page.route('**/api/config', async route => {
    const first = ++reads === 1;
    const response = await route.fetch();
    if(first) await paused;
    await route.fulfill({ response });
  });
  try {
    await page.goto('/');
    await page.locator('#navTabs [data-tab=config]').click();
    await expect.poll(() => reads).toBe(1);
    await page.locator('#refreshConfigBtn').click();
    await expect(page.locator('#adminStatus')).toContainText('已连接管理 API');
    await page.locator('#configItemList').getByRole('button').first().click();
    const name = page.locator('#configFields [name=name]');
    await name.fill('newer draft');
    const late = page.waitForResponse('**/api/config');
    release();
    await (await late).finished();
    await expect(page.locator('#configEditorTitle')).toHaveText('编辑节点');
    await expect(name).toHaveValue('newer draft');
  } finally {
    release();
  }
});

test('returning to a clean editor keeps the selection and picks up external changes', async ({ page, request }) => {
  const headers = { Authorization: 'Bearer test-token' };
  const name = 'changed-in-another-session';
  await page.addInitScript(() => localStorage.setItem('serverstatusAdminToken', 'test-token'));
  await page.route('**/json/stats.json*', route => route.fulfill({ json: { servers: [], updated: Math.floor(Date.now()/1000) } }));
  await page.goto('/');
  const configTab = page.locator('#navTabs [data-tab=config]');
  const sslTab = page.locator('#navTabs [data-tab=ssl]');
  await configTab.click();
  await page.locator('#configItemList').getByRole('button').first().click();
  await sslTab.click();
  const read = page.waitForResponse('**/api/config');
  await configTab.click();
  await (await read).finished();
  await expect(page.locator('#configEditorTitle')).toHaveText('编辑节点');
  await page.locator('#configTypeTabs [data-type=monitors]').click();
  await sslTab.click();
  try {
    const created = await request.post('/api/monitors', { headers, data: { name, host: 'localhost:80', type: 'tcp' } });
    expect(created.status()).toBe(201);
    await configTab.click();
    await expect(page.locator('#configItemList').getByRole('button', { name: new RegExp(name) })).toBeVisible();
  } finally {
    await request.delete('/api/monitors/' + name, { headers });
  }
});

for (const reuseName of [false, true]) {
  test(`a stale reset cannot clear a recreated node (same display name: ${reuseName})`, async ({ page, request }) => {
    const { connect } = require('node:net');
    const { createInterface } = require('node:readline');
    const headers = { Authorization: 'Bearer test-token' };
    const username = 'reset-test';
    const route = '/api/servers/' + username;
    const original = { username, password: 'fixture', name: 'old-node', host: 'old-host', type: 'kvm',
      location: 'US', rack: 'A2', labels: { owner: 'ops' } };
    let wire;
    try {
      expect((await request.post('/api/servers', { headers, data: original })).status()).toBe(201);
      await page.addInitScript(() => localStorage.setItem('serverstatusAdminToken', 'test-token'));
      await page.goto('/');
      await page.locator('#navTabs [data-tab=config]').click();
      await page.locator('#configItemList').getByText(original.name, { exact: true }).click();
      await page.locator('#configForm [name=location]').fill('SG');
      const saved = page.waitForResponse(r => r.request().method() === 'PUT');
      await page.locator('#configForm button[type=submit]').click();
      const { server } = await (await saved).json();
      expect(server).toMatchObject({ location: 'SG', rack: 'A2', labels: { owner: 'ops' } });
      await expect(page.locator('#adminStatus')).toContainText('已保存');
      expect((await request.delete(route, { headers })).status()).toBe(200);
      const replacement = reuseName ? server : { ...server, name: 'new-node', host: 'new-host' };
      expect((await request.post('/api/servers', { headers, data: replacement })).status()).toBe(201);

      wire = connect(35699, '127.0.0.1');
      const lines = createInterface({ input: wire })[Symbol.asyncIterator]();
      expect((await lines.next()).value).toContain('Authentication required');
      wire.write(username + ':fixture\n');
      expect((await lines.next()).value).toContain('successful');
      expect((await lines.next()).value).toContain('IPv4');
      wire.write('pong on\n');
      for (const bytes of [1000, 6500]) {
        wire.write('update ' + JSON.stringify({ network_in: bytes, network_out: bytes * 2, uptime: 1000 }) + '\n');
        expect((await lines.next()).value).toBe('0');
      }

      async function reset() {
        page.once('dialog', dialog => dialog.accept());
        const result = page.waitForResponse(r => r.url().endsWith('/reset-traffic'));
        await page.locator('#resetTrafficBtn').click();
        return (await result).status();
      }
      async function usage() {
        const data = await (await request.get('/json/stats.json')).json();
        const node = data.servers.find(s => s.name === replacement.name);
        return [node.month_network_in, node.month_network_out];
      }
      expect(await usage()).toEqual([5500, 11000]);
      expect(await reset()).toBe(412);
      await expect(page.locator('#adminStatus')).toContainText('请刷新配置');
      expect(await usage()).toEqual([5500, 11000]);
      await page.locator('#refreshConfigBtn').click();
      await expect(page.locator('#resetTrafficBtn')).toBeHidden();
      await page.locator('#configItemList').getByText(replacement.name, { exact: true }).click();
      expect(await reset()).toBe(200);
      expect(await usage()).toEqual([0, 0]);
    } finally {
      if (wire) wire.destroy();
      await request.delete(route, { headers });
    }
  });
}
