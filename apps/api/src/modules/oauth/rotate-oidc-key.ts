import {Database,EventBus} from '../../core';
import {SecretKeys,SecretStore} from '../secrets';
import {OidcKeys} from './oidc';

async function main() {
  const db=new Database(new EventBus());
  try {
    const keys=new OidcKeys(new SecretStore(new SecretKeys()),db);
    const next=await keys.rotate();
    console.log('Published OIDC signing key',next.kid,'for activation at',next.sign_from.toISOString());
  } finally {
    await db.pool.end();
  }
}
void main().catch(()=>{
  console.error('OIDC signing key rotation failed. Check the database and the configured encryption keys.');
  process.exitCode=1;
});
