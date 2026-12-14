import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { ApiErrorBody } from '@taskcup/shared';
import { ApiError, Database, EventBus } from './core';
import { createFirstAdmin, resetAdminPassword } from './modules/auth';

async function main() {
  const db = new Database(new EventBus());
  const generated = !process.env.PASSWORD;
  const password =
    process.env.PASSWORD || randomBytes(24).toString('base64url');
  try {
    if (process.argv[2] === 'reset-password') {
      const flags = process.argv.slice(3);
      if (flags.some(flag=>!['--reset-mfa','--sso-recovery'].includes(flag)))
        throw new Error('Usage: reset-password [--reset-mfa] [--sso-recovery]');
      const resetMfa = flags.includes('--reset-mfa');
      const admin = await resetAdminPassword(db, process.env.EMAIL, password, resetMfa,flags.includes('--sso-recovery'));
      process.stdout.write(
        'Reset password' + (resetMfa ? ' and two-step verification' : '') + ' for administrator ' + admin.email + '\n',
      );
    } else {
      const user = await createFirstAdmin(db, {
        email: process.env.EMAIL,
        name: process.env.NAME,
        password,
        language: 'en',
      });
      process.stdout.write('Created administrator ' + user.email + '\n');
    }
    if (generated)
      process.stdout.write('Temporary password: ' + password + '\n');
  } finally {
    await db.onApplicationShutdown();
  }
}
void main().catch((error: unknown) => {
  const message =
    error instanceof ApiError
      ? (error.getResponse() as ApiErrorBody).error.message
      : error instanceof Error
        ? error.message
        : 'Could not create administrator';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
