// Run a second real Taskcup in the test container, using the compose-generated test certificate.
import {createServer} from 'node:https';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createTestServer} from '../harness';
import {tokenHash} from '../../src/core';

async function start(){
  const f=await createTestServer();
  const tls=createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},f.app.getHttpAdapter().getInstance());
  tls.listen(0,'127.0.0.1');
  await once(tls,'listening');
  const address=tls.address();
  if (!address || typeof address==='string') throw Error('No HTTPS listener');
  const origin='https://127.0.0.1:'+address.port;
  process.env.APP_ORIGIN=origin;
  const token=randomBytes(32).toString('hex');
  const {rows:[user]}=await f.db.pool.query("INSERT INTO users(name,email) VALUES('Полина Миронова','polina@peers.test') RETURNING id");
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[user.id]);
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[user.id,tokenHash(token)]);
  process.once('disconnect',async ()=>{
    tls.closeAllConnections();
    await new Promise<void>(resolve=>tls.close(()=>resolve()));
    await f.close();
  });
  process.send!({origin,cookie:'taskcup_session='+token});
}
void start().catch(()=>{process.exitCode=1;process.disconnect?.();});
