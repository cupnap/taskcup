import { Pool } from 'pg';
import { attachmentKeyStatus, requestAttachmentRotation } from '../issues';
import { rotateSecrets, SecretKeys, SecretStore } from './index';

async function main() {
  const keys = new SecretKeys();
  const pool = new Pool({connectionString:process.env.DATABASE_URL});
  try {
    const before = await attachmentKeyStatus(pool, keys);
    if (before.missingKeys) {
      console.error('Attachment keys are missing. Restore them to TASKCUP_SECRET_KEYS before rotating.');
      process.exitCode = 1;
      return;
    }
    console.log('Rotated integration secrets:', await rotateSecrets(pool, new SecretStore(keys)));
    await requestAttachmentRotation(pool, keys);
    const progress = await attachmentKeyStatus(pool, keys);
    console.log('Attachment key rotation progress:', progress);
    if (progress.filesOnOldKeys || progress.thumbnailsOnOldKeys || progress.unverified || progress.missingKeys || progress.retiredOnOldKeys) {
      console.warn('Attachment rotation will continue in the API worker with the active key. Keep all existing keys in TASKCUP_SECRET_KEYS until these counts reach zero.');
      process.exitCode = 1;
    }
  } finally { await pool.end(); }
}
void main().catch(() => {
  console.error('Secret rotation failed. Check the database connection and configured key versions.');
  process.exitCode = 1;
});
