import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Bridge } from '../../src/adapters/weixin/bridge.mjs';
import { readJson, writeJson } from '../../src/shared/storage.mjs';

for (const command of ['login', 'login-start']) test(`${command} appears in Cardbush before displaying a QR code`, { timeout: 20000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-cli-onboarding-'));
  const protocol = 'cardbush.webhook.v1'; let pending, approved = false, qrCalls = 0, child, output = '';
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/fixture/qr-requested') { qrCalls++; res.end('{}'); return; }
    if (req.url.endsWith('/discovery')) { res.end(JSON.stringify({ protocol, capabilities: ['local_pairing'] })); return; }
    if (req.method === 'POST') { let body = ''; for await (const part of req) body += part; pending = JSON.parse(body); }
    res.end(JSON.stringify({ protocol, requestId: pending?.requestId, status: approved ? 'connected' : 'pending',
      ...(approved ? { connection: { endpoint: base + '/api/webhooks/v1/fixture/messages', token: 'a'.repeat(64), title: 'Chosen conversation' } } : {}) }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    child = spawn(process.execPath, ['--import', pathToFileURL(resolve('test/weixin/fixtures/cli-fetch.mjs')).href, 'bin/cardbush-bridges.mjs', command, 'weixin'], {
      cwd: process.cwd(), windowsHide: true, env: { ...process.env, NODE_OPTIONS: '', NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '',
        CARDBUSH_WEIXIN_DATA: root, CARDBUSH_WEBHOOK_URL: base }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
    const exited = once(child, 'exit');
    for (let i = 0; i < 120 && !pending && child.exitCode === null; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(pending, output); assert.equal(pending.name, '微信服务');
    await new Promise(r => setTimeout(r, 150));
    assert.match(output, /连接服务/); assert.equal(qrCalls, 0, 'QR login cannot skip Cardbush connection approval');
    approved = true;
    assert.equal((await exited)[0], 0, output);
    assert.equal(qrCalls, 1); assert.match(output, /已连接 Cardbush 会话/); assert.match(output, /请用微信扫描二维码/);
    const saved = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'));
    assert.equal(saved.cardbush.url, base + '/api/webhooks/v1/fixture/messages'); assert.equal(saved.pairing, undefined);
  } finally {
    if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    server.closeAllConnections(); await new Promise(r => server.close(r)); await rm(root, { recursive: true, force: true });
  }
});

test('confirmed QR login archives a changed bot queue and keeps the existing Assistant binding', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-cli-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = 'http://127.0.0.1:1';
  const config = { port: 4792, callbackToken: 'b'.repeat(64), cardbush: { url: base + '/api/webhooks/v1/existing/messages', token: 'a'.repeat(64) } };
  const queue = { version: 1, accountId: 'original-fixture-bot', cursor: 'old-cursor',
    records: [{ id: 'pending-reply', next: { sequence: 2, text: 'pending text' } }],
    outbound: [{ eventId: 'pending-file', done: false, filesSent: 0 }] };
  await mkdir(join(root, 'outbound-files'));
  await Promise.all([
    writeJson(join(root, 'config.json'), config),
    writeJson(join(root, 'account.json'), { id: queue.accountId, userId: 'fixture-user', token: 'previous-token' }),
    writeJson(join(root, 'queue.json'), queue),
    writeJson(join(root, 'login.json'), { qrcode: 'fixture-qr', base: 'https://ilinkai.weixin.qq.com', createdAt: Date.now() }),
    writeFile(join(root, 'outbound-files', 'pending-staged-file'), 'archived file bytes'),
  ]);
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', pathToFileURL(resolve('test/weixin/fixtures/cli-fetch.mjs')).href,
    'bin/cardbush-bridges.mjs', 'login-check', 'weixin', '--proxy', base], {
    env: { ...process.env, CARDBUSH_WEIXIN_DATA: root, CARDBUSH_WEBHOOK_URL: base, NODE_OPTIONS: '' }, windowsHide: true,
  });
  assert.match(stdout, /旧微信队列及待发文件已归档/);
  assert.match(stdout, /微信登录成功/);
  const [archiveId] = await readdir(join(root, 'queue-archives'));
  const archive = join(root, 'queue-archives', archiveId);
  assert.deepEqual(await readJson(join(archive, 'queue.json')), queue);
  assert.equal(await readFile(join(archive, 'outbound-files', 'pending-staged-file'), 'utf8'), 'archived file bytes');
  assert.deepEqual(await readJson(join(root, 'config.json')), config);
  const account = await readJson(join(root, 'account.json'));
  assert.equal(account.id, 'fixture-bot');
  const bridge = await new Bridge(root, config, account, {}).load();
  assert.deepEqual(bridge.state, { version: 1, accountId: account.id, cursor: '', records: [], outbound: [] });
});
