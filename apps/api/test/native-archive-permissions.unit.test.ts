import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AttachmentStorage } from '../src/modules/issues/attachment-storage';
import { SecretKeys } from '../src/modules/secrets';
import { saveRestoreUploadChunk } from '../src/modules/site-export/restore-upload-storage';
import { writeBackupEnvelope } from '../tools/site-backup/archive-envelope';

test('native archive users share only published attachments, uploads and encrypted archives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'taskcup-archive-permissions-'));
  t.after(() => rm(root, {force:true,recursive:true}));
  const oldMask = process.umask(0o007);
  t.after(() => { process.umask(oldMask); });
  const oldSetting = process.env.TASKCUP_SHARED_ARCHIVE_FILES;
  const oldDirectory = process.env.ATTACHMENTS_DIR;
  const oldKeys = process.env.TASKCUP_SECRET_KEYS;
  const oldKey = process.env.TASKCUP_SECRET_ACTIVE_KEY;
  t.after(() => {
    for (const [name,value] of [
      ['TASKCUP_SHARED_ARCHIVE_FILES', oldSetting], ['ATTACHMENTS_DIR', oldDirectory],
      ['TASKCUP_SECRET_KEYS', oldKeys], ['TASKCUP_SECRET_ACTIVE_KEY', oldKey],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.TASKCUP_SECRET_KEYS = 'test:' + Buffer.alloc(32, 1).toString('base64');
  process.env.TASKCUP_SECRET_ACTIVE_KEY = 'test';
  const keys = new SecretKeys();
  const payload = join(root, 'payload');
  await writeFile(payload, 'test');
  const mode = async (path:string) => (await stat(path)).mode & 0o777;

  for (const option of ['0','1']) {
    process.env.TASKCUP_SHARED_ARCHIVE_FILES = option;
    process.env.ATTACHMENTS_DIR = join(root, 'attachments-' + option);
    const attachment = new AttachmentStorage(keys);
    const prepared = await attachment.prepareBytes('fixture', Buffer.from('attachment'));
    const uploads = join(root, 'uploads-' + option);
    await saveRestoreUploadChunk(uploads, 0, Buffer.from('chunk'));
    const output = join(root, 'backup-' + option);
    await writeBackupEnvelope(output, {}, payload, 4, keys);
    const expectedFile = option === '1' ? 0o660 : 0o600;
    const expectedDirectory = option === '1' ? 0o770 : 0o700;
    for (const file of [prepared, join(uploads,'0.part'), output]) {
      assert.equal(await mode(file), expectedFile, file.split('/').at(-1));
    }
    assert.equal(await mode(uploads), expectedDirectory);
  }
});
