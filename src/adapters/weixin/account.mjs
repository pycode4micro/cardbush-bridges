import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJson } from '../../shared/storage.mjs';

const rotationFile = 'queue-rotation.json';
const archiveFiles = ['outbound-files', 'queue.json'];
const info = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

async function archiveDirectory(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error('queue_archive_conflict');
}

// The caller holds the service lock. Commit the new account only after every
// old delivery asset has been moved. A restart resumes the same archive.
export async function resumeAccountRotation(root) {
  const transactionPath = join(root, rotationFile);
  const rotation = await readJson(transactionPath, null);
  if (!rotation) return;
  const { archiveId, previousBotId, next, hasOutboundFiles } = rotation;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(archiveId ?? '') || typeof hasOutboundFiles !== 'boolean' ||
      !previousBotId || !next?.id || !next.userId || !next.token || !next.baseUrl || previousBotId === next.id) {
    throw Error('invalid_queue_rotation');
  }
  const accountPath = join(root, 'account.json');
  const account = await readJson(accountPath, null);
  if (account?.userId !== next.userId || ![previousBotId, next.id].includes(account.id)) throw Error('queue_archive_conflict');

  const parent = join(root, 'queue-archives'), archive = join(parent, archiveId);
  await archiveDirectory(parent);
  await archiveDirectory(archive);
  const moves = [];
  for (const name of archiveFiles) {
    const source = join(root, name), target = join(archive, name);
    const [current, moved] = await Promise.all([info(source), info(target)]);
    const entry = current ?? moved;
    const queue = name === 'queue.json';
    if (Boolean(entry) !== (queue || hasOutboundFiles) || (current && moved) ||
        (entry && (entry.isSymbolicLink() || (queue ? !entry.isFile() : !entry.isDirectory())))) {
      throw Error('queue_archive_conflict');
    }
    if (queue && (await readJson(current ? source : target)).accountId !== previousBotId) throw Error('queue_archive_conflict');
    if (current) moves.push([source, target]);
  }
  for (const [source, target] of moves) await rename(source, target);
  await writeJson(accountPath, next);
  await unlink(transactionPath);
  return archive;
}

export async function saveWeixinLogin(root, next) {
  const accountPath = join(root, 'account.json');
  const [previous, queue] = await Promise.all([readJson(accountPath, null), readJson(join(root, 'queue.json'), null)]);
  if (queue && previous && previous.userId !== next.userId) throw Error('queue_account_mismatch');
  if (!queue || queue.accountId === next.id) {
    await writeJson(accountPath, next);
    return;
  }
  if (!previous?.id || queue.accountId !== previous.id) throw Error('queue_account_mismatch');

  const hasOutboundFiles = Boolean(await info(join(root, 'outbound-files')));
  await writeJson(join(root, rotationFile), { archiveId: randomUUID(), previousBotId: previous.id, next, hasOutboundFiles });
  return resumeAccountRotation(root);
}
