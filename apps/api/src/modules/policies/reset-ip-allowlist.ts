import {Pool} from 'pg';
import {appendEvents} from '../../core/outbox/storage';
import {appendAudit} from '../../core/audit';

async function reset() {
  const pool=new Pool({connectionString:process.env.DATABASE_URL});
  try {
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      const {rows:[settings]}=await client.query<{version:number}>(
        "UPDATE policy_settings SET ip_allowlist='{}',version=version+1 WHERE cardinality(ip_allowlist)>0 RETURNING version");
      if (settings) {
        await appendEvents(client,[{type:'policies.settings.changed',payload:{version:settings.version}}]);
        await appendAudit(client,null,{actorId:null,via:'system',credentialId:null,projectId:null,objectId:null,
          action:'policies.manage',ip:null,userAgent:'taskcup-cli',details:{method:'CLI',route:'reset-ip-allowlist'}});
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } finally { await pool.end(); }
}

void reset().catch(()=>{console.error('IP allowlist reset failed');process.exitCode=1;});
