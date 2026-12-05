import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJson } from '../../src/shared/storage.mjs';
import { resumeAccountRotation, saveWeixinLogin } from '../../src/adapters/weixin/account.mjs';

const previous = { id: 'old-bot', userId: 'same-user', token: 'old-fixture-token', baseUrl: 'https://ilinkai.weixin.qq.com' };
const next = { ...previous, id: 'new-bot', token: 'new-fixture-token' };
const queued = { version: 1, accountId: previous.id, cursor: 'old-cursor', records: [{ id: 'pending', accepted: true }],
  outbound: [{ eventId: 'file', done: false, filesSent: 0 }] };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wx-queue-rotation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = name => join(root, name + '.json');
  await Promise.all([writeJson(path('account'), previous), writeJson(path('queue'), queued), mkdir(join(root, 'outbound-files'))]);
  await writeFile(join(root, 'outbound-files', 'pending-bytes'), 'unsent attachment');
  return { root, path };
}

test('ordinary token refresh keeps the existing queue and its cursor', async t => {
  const { root, path } = await fixture(t);
  const refreshed = { ...previous, token: 'refreshed-fixture-token' };
  assert.equal(await saveWeixinLogin(root, refreshed), undefined);
  assert.deepEqual(await readJson(path('account')), refreshed);
  assert.deepEqual(await readJson(path('queue')), queued);
  assert.equal(await readFile(join(root, 'outbound-files', 'pending-bytes'), 'utf8'), 'unsent attachment');
});

test('another Weixin user cannot claim the old queue or replace its credentials', async t => {
  const { root, path } = await fixture(t);
  await assert.rejects(saveWeixinLogin(root, { ...next, userId: 'another-user' }), /queue_account_mismatch/);
  assert.deepEqual(await readJson(path('account')), previous);
  assert.deepEqual(await readJson(path('queue')), queued);
  assert.equal(await readJson(path('queue-rotation'), null), null);
});

for (const stage of ['files moved', 'account committed']) test(`resumes rotation after interruption with ${stage}`, async t => {
  const { root, path } = await fixture(t);
  const archiveId = randomUUID(), archive = join(root, 'queue-archives', archiveId);
  await mkdir(archive, { recursive: true });
  await writeJson(path('queue-rotation'), { archiveId, previousBotId: previous.id, next, hasOutboundFiles: true });
  await rename(join(root, 'outbound-files'), join(archive, 'outbound-files'));
  if (stage === 'account committed') {
    await rename(path('queue'), join(archive, 'queue.json'));
    await writeJson(path('account'), next);
  }
  assert.equal(await resumeAccountRotation(root), archive);
  assert.equal(await resumeAccountRotation(root), undefined);
  assert.deepEqual(await readJson(path('account')), next);
  assert.deepEqual(await readJson(join(archive, 'queue.json')), queued);
  assert.equal(await readFile(join(archive, 'outbound-files', 'pending-bytes'), 'utf8'), 'unsent attachment');
  assert.equal(await readJson(path('queue'), null), null);
  assert.equal(await readJson(path('queue-rotation'), null), null);
});
