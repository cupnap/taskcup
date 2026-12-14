import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {IncomingMessage} from 'node:http';
import {Socket} from 'node:net';
import {test} from 'node:test';
import {clientAddress} from '../src/core/client-address';

test('trusted proxy lookups are shared until TTL and refreshed before trusting a changed address',async t=>{
  const previous=process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST='proxy.test';
  t.after(()=>{if(previous===undefined) delete process.env.TRUSTED_PROXY_HOST;else process.env.TRUSTED_PROXY_HOST=previous;});
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  let proxyAddress='127.0.0.1';
  const lookup=t.mock.method(dns,'lookup',async ()=>[{address:proxyAddress,family:4}]);
  const socket=new Socket();
  t.after(()=>{socket.destroy();});
  Object.defineProperty(socket,'remoteAddress',{value:'::ffff:7f00:1'});
  const request=new IncomingMessage(socket);
  request.headers['x-forwarded-for']='::ffff:cb00:7105';
  const addresses=await Promise.all(Array.from({length:15},()=>clientAddress(request)));
  assert.ok(addresses.every(address=>address==='203.0.113.5'));
  assert.equal(lookup.mock.callCount(),1);
  proxyAddress='192.0.2.19';
  now+=31_000;
  assert.equal(await clientAddress(request),'127.0.0.1');
  assert.equal(lookup.mock.callCount(),2);
});
