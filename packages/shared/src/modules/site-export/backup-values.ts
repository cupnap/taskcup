import { z } from 'zod';

export const siteBackupEncryptedMagic = 'TASKCUP-BACKUP\0\x02';

export const siteBackupFormatSchema = z.enum(['native','xml']);
export const siteBackupStateSchema = z.enum(['queued','running','ready','failed']);
