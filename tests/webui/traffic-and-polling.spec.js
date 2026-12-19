const { test, expect } = require('@playwright/test');
const { connect } = require('node:net');
const { createInterface } = require('node:readline');

async function editNode(page, name = 'fixture-node') {
  await page.goto('/');
  await page.locator('#navTabs [data-tab=config]').click();
  await page.locator('#adminToken').fill('test-token');
  await page.locator('#adminTokenForm button[type=submit]').click();
  await expect(page.locator('#adminStatus')).toContainText('已连接管理 API');
  await page.locator('#configItemList').getByText(name, { exact: true }).click();
}

test('invalid or cancelled login changes never replace a ledger', async ({ page }) => {
  await editNode(page);
  const writes = [];
  await page.route('**/api/servers/**', route => {
    writes.push(route.request().method());
    return route.abort();
  });
  const username = page.locator('#configFields [name=username]');
  const save = page.locator('#configForm button[type=submit]');
  for (const login of ['hk/01', 'hk:01']) {
    await username.fill(login);
    await save.click();
    await expect(page.locator('#adminStatus')).toContainText('不能包含冒号或斜杠');
  }
  await username.fill('different-login');
  let message;
  page.once('dialog', dialog => {
    message = dialog.message();
    return dialog.dismiss();
  });
  await save.click();
  expect(message).toContain('新建流量账本');
  expect(writes).toEqual([]);
});

test('a reset identifies the reported direction and shows the retained amount', async ({ page, request }) => {
  const headers = { Authorization: 'Bearer test-token' };
  const node = { username: 'partial', password: 'fixture', name: 'partial-node', type: 'kvm', host: 'test', location: 'SG' };
  expect((await request.post('/api/servers', { headers, data: node })).status()).toBe(201);
  let wire;
  try {
    await request.get('/json/stats.json'); // consume the config reload signal
    await editNode(page, node.name);
    wire = connect(35699, '127.0.0.1');
    const lines = createInterface({ input: wire })[Symbol.asyncIterator]();
    expect((await lines.next()).value).toContain('Authentication required');
    wire.write('partial:fixture\n');
    expect((await lines.next()).value).toContain('successful');
    expect((await lines.next()).value).toContain('IPv4');
    wire.write('pong on\n');
    async function send(report) {
      wire.write('update ' + JSON.stringify(report) + '\n');
      expect((await lines.next()).value).toBe('0');
    }
    async function reset(text, remaining) {
      page.once('dialog', dialog => dialog.accept());
      const response = page.waitForResponse(r => r.url().endsWith('/reset-traffic'));
      await page.locator('#resetTrafficBtn').click();
      expect((await response).status()).toBe(200);
      await expect(page.locator('#adminStatus')).toContainText(text);
      const publicData = await (await request.get('/json/stats.json')).json();
      const row = publicData.servers.find(r => r.name === node.name);
      expect([row.month_network_in, row.month_network_out]).toEqual(remaining);
    }
    await send({ network_in: 1e9, network_out: 1e9 });
    await send({ network_in: 2e9, network_out: 3e9 });
    await send({ network_in: 4e9 });
    await reset('下行已重置为 0。上行未上报，保留 2.0GB', [0, 2e9]);
    await send({ network_in: 5e9, network_out: 4e9 });
    await send({ network_out: 5e9 });
    await reset('上行已重置为 0。下行未上报，保留 1.0GB', [1e9, 0]);
    await send({ network_in: 6e9, network_out: 6e9 });
    await reset('月流量已重置为 0', [0, 0]);
  } finally {
    wire?.destroy();
    await request.delete('/api/servers/' + node.username, { headers });
  }
});

test('typing during a manual refresh preserves the editor and its draft', async ({ page }) => {
  await editNode(page);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/config', async route => {
    const response = await route.fetch();
    await pending;
    await route.fulfill({ response });
  });
  const name = page.locator('#configFields [name=name]');
  const sent = page.waitForRequest('**/api/config');
  const received = page.waitForResponse('**/api/config');
  try {
    await page.locator('#refreshConfigBtn').click();
    await sent;
    await name.fill('newer draft');
    await page.locator('#configFields [name=disabled]').check();
  } finally {
    release();
  }
  await (await received).finished();
  await expect(page.locator('#configEditorTitle')).toHaveText('编辑节点');
  await expect(name).toHaveValue('newer draft');
  await expect(page.locator('#configFields [name=disabled]')).toBeChecked();
  await page.locator('#refreshConfigBtn').click();
  await expect(page.locator('#configEditorTitle')).toHaveText('新增节点');
});

for (const width of [1280, 390]) {
  test(`a metrics poll between pointer down and up still opens the node at ${width}px`, async ({ page }) => {
    const node = { name: 'live', node_id: 'stable', online4: true, location: 'SG', cpu: 1 };
    await page.route('**/json/stats.json*', route => route.fulfill({ json: {
      updated: String(Math.floor(Date.now() / 1000)), servers: [node]
    } }));
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/');
    const button = page.locator('button.node-name:visible');
    await button.scrollIntoViewIfNeeded();
    const original = await button.elementHandle();
    const box = await original.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    node.cpu = 97;
    await page.evaluate(() => fetchData());
    await expect(page.locator(width > 700 ? '.gauge-half[data-type=cpu]' : '#serversCards')).toContainText('97%');
    expect(await original.evaluate(el => el.isConnected)).toBe(true);
    await page.mouse.up();
    await expect(page.locator('#detailModal')).toBeVisible();
    await expect(page.locator('#detailModal')).toContainText('live');
  });
}

test('blocked storage still allows live data, theme changes and the admin editor', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Storage is blocked', 'SecurityError'); }
  }));
  await editNode(page);
  await expect(page.locator('#configFields [name=username]')).toHaveValue('s01');
  await page.locator('#themeToggle').click();
  await expect(page.locator('body')).toHaveClass(/light/);
  await page.locator('#navTabs [data-tab=servers]').click();
  await page.evaluate(() => fetchData());
  await expect(page.locator('#serversBody').getByText('fixture-node', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});
