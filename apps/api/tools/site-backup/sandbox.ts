import { setupSchema } from '@taskcup/shared';
import type { Pool } from 'pg';
import { appendAudit } from '../../src/core/audit';
import { migrate } from '../../src/migrate';
import { hashPassword, validatePassword } from '../../src/modules/sessions';
import { copySandboxStructure } from './sandbox-copy';

export async function sanitizeSandbox(source: Pool,target: Pool,credentials = {
  email:process.env.SANDBOX_ADMIN_EMAIL,password:process.env.SANDBOX_ADMIN_PASSWORD,
}) {
  const owner = setupSchema.safeParse({...credentials,name:'Администратор песочницы'});
  if (!owner.success) throw new Error('Set a valid SANDBOX_ADMIN_EMAIL and SANDBOX_ADMIN_PASSWORD');
  const existing = await target.query("SELECT FROM pg_class WHERE oid=to_regclass('public.taskcup_migrations')");
  if (source===target || existing.rowCount) throw new Error('Sandbox requires a fresh scratch database');
  await migrate(target);
  const client = await target.connect();
  try {
    const {email,password,name} = owner.data;
    await validatePassword({client,publish:()=>undefined},password);
    const {rows:[admin]} = await client.query<{id:string}>(
      'INSERT INTO users(email,name,password_hash,sysadmin) VALUES($1,$2,$3,true) RETURNING id',
      [email,name,await hashPassword(password)],
    );
    await copySandboxStructure(source,client,admin!.id);
    await client.query('BEGIN');
    await client.query('INSERT INTO site_export_sandbox DEFAULT VALUES');
    await appendAudit(client,admin,{
      via:'system',actorId:null,credentialId:null,action:'site-export.manage',projectId:null,objectId:null,
      ip:null,userAgent:'other',details:{method:'CLI',route:'restore-sandbox'},
    });
    await client.query('COMMIT');
  } finally {
    // Discard the session and any temporary ID mapping after copy or failure.
    client.release(true);
  }
}
