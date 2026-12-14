import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { ApiError } from '../src/core/errors';
import { OutboundClient } from '../src/core/outbound';

const denied = (code: string) => (error: unknown) => error instanceof ApiError &&
  (error.getResponse() as {error:{code:string}}).error.code === code;

const forbiddenAddresses = [
  '0.0.0.0','0.1.2.3','10.0.0.1','10.255.255.255','100.64.0.1','100.127.255.255',
  '127.0.0.1','127.255.255.254','169.254.0.2','169.254.169.254','172.16.0.1','172.31.255.254',
  '192.0.0.1','192.0.2.1','192.88.99.1','192.168.0.1','198.18.1.1','198.51.100.1','203.0.113.1',
  '224.0.0.1','239.255.255.255','240.0.0.1','255.255.255.255','[::]','[::1]','[fe80::1]',
  '[fec0::1]','[fc00::1]','[fd00:ec2::254]','[ff02::1]','[::ffff:192.0.2.1]','[::ffff:7f00:1]',
  '[64:ff9b::1]','[2001::1]','[2001:db8::1]','[2002:c000:201::1]','[3fff::1]',
  '2130706433','0177.0.0.1','0x7f000001','0','127.1','１２７.０.０.１',
];

function env(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

test('address and URL policy rejects special, private, translated and ambiguous destinations before transport', async t => {
  env(t, 'OUTBOUND_ALLOWLIST', '');
  const client = new OutboundClient(async () => { throw Error('unexpected DNS resolution'); });
  for (const host of forbiddenAddresses)
    await assert.rejects(client.request('http://' + host + '/'), denied('OUTBOUND_ADDRESS'), host);
  for (const url of ['file:///var/empty','ftp://host.test','https://user:pass@host.test','http://bad.example host','/relative'])
    await assert.rejects(client.request(url), denied('OUTBOUND_ADDRESS'), url);
});

async function local(t: TestContext) {
  const seen: {path:string; host?:string; authorization?:string; method?:string; body:string}[] = [];
  const server = createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(Buffer.from(chunk));
    seen.push({path:req.url!, host:req.headers.host, authorization:req.headers.authorization, method:req.method, body:Buffer.concat(body).toString()});
    if (req.url === '/slow') { res.write('a'); return; }
    if (req.url === '/large') { res.write(Buffer.alloc(4096)); res.end(Buffer.alloc(4096)); return; }
    if (req.url === '/length') { res.writeHead(200, {'Content-Length':'8192'}); res.end(Buffer.alloc(8192)); return; }
    const redirects:Record<string,string> = {
      '/same':'/result', '/outside':'http://hidden.test/result', '/cycle':'/cycle',
      '/origin':'http://other.test:' + port + '/result',
    };
    const target = redirects[req.url!];
    if (target) { res.writeHead(302, {Location:target}); res.end(); return; }
    res.end('Готово');
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
  });
  const {port} = server.address() as {port:number};
  return {port, seen, url:'http://git.test:' + port};
}

test('each hop pins its single DNS result, preserves Host and ignores environment proxy settings', async t => {
  env(t,'OUTBOUND_ALLOWLIST','127.0.0.0/30');
  env(t,'HTTP_PROXY','http://127.0.0.1:1');
  const server = await local(t);
  let calls = 0;
  const client = new OutboundClient(async () => [{address:++calls === 1 ? '127.0.0.1' : '127.0.0.4', family:4}]);
  const reply = await client.request(server.url + '/result', {method:'POST', headers:{Authorization:'Bearer test'}, body:'Тест'});
  assert.equal(reply.status,200);
  assert.equal(reply.body.toString(),'Готово');
  assert.deepEqual(server.seen,[{path:'/result',host:'git.test:'+server.port,method:'POST',authorization:'Bearer test',body:'Тест'}]);
  assert.equal(calls,1);
  await assert.rejects(client.request(server.url), denied('OUTBOUND_ADDRESS'));
  assert.equal(calls,2);
});

test('mixed DNS results and internal hosts outside explicit host or CIDR grants are denied', async t => {
  env(t,'OUTBOUND_ALLOWLIST','git.test,10.23.4.0/24,fd10:1234::/48');
  const mixed = new OutboundClient(async () => [{address:'10.23.4.1', family:4}, {address:'10.23.5.1',family:4}]);
  await assert.rejects(mixed.request('http://unlisted.test'), denied('OUTBOUND_ADDRESS'));
  for (const address of ['fd10:1235::1','fd00:ec2::254','169.254.169.254','::ffff:10.23.4.1']) {
    const client = new OutboundClient(async () => [{address,family:address.includes(':') ? 6 : 4}]);
    await assert.rejects(client.request('http://other.test'), denied('OUTBOUND_ADDRESS'), address);
  }
});

test('redirects default to manual, revalidate every hop and keep credentials at their origin', async t => {
  env(t,'OUTBOUND_ALLOWLIST','git.test,other.test');
  const f = await local(t);
  const resolved:string[] = [];
  const client = new OutboundClient(async host => {
    resolved.push(host);
    return [{address:'127.0.0.1',family:4}];
  });
  assert.equal((await client.request(f.url+'/same')).status,302);
  assert.deepEqual(resolved,['git.test']);
  await assert.rejects(client.request(f.url+'/outside',{maxRedirects:1}),denied('OUTBOUND_ADDRESS'));
  assert.deepEqual(resolved,['git.test','git.test','hidden.test']);
  const follow = await client.request(f.url+'/origin', {maxRedirects:1, headers:{Authorization:'Bearer local-test'}});
  assert.equal(follow.status,200);
  assert.equal(f.seen.at(-1)?.authorization, undefined);
  assert.equal(f.seen.at(-1)?.host, 'other.test:'+f.port);
  await assert.rejects(client.request(f.url+'/cycle',{maxRedirects:1}),denied('OUTBOUND_REDIRECT'));
  for (const name of ['Host','proxy-authorization','transfer-encoding','connection'])
    await assert.rejects(client.request(f.url,{headers:{[name]:'invalid'}}),denied('OUTBOUND_INPUT'));
});

test('deadlines cover DNS, TLS handshake and streaming, and byte limits cover chunked and declared responses', async t => {
  env(t,'OUTBOUND_ALLOWLIST','127.0.0.1/32');
  env(t,'OUTBOUND_TIMEOUT_MS','250');
  env(t,'OUTBOUND_CONNECT_TIMEOUT_MS','30');
  env(t,'OUTBOUND_MAX_RESPONSE_BYTES','1024');
  const f = await local(t);
  const ip = 'http://127.0.0.1:'+f.port;
  const client = new OutboundClient(async () => new Promise(()=>{}));
  await assert.rejects(client.request('http://hung.test'),denied('OUTBOUND_TIMEOUT'));
  // The local test server accepts TCP but deliberately never speaks TLS.
  const silent = (await import('node:net')).createServer(socket => socket.on('data',()=>{}));
  silent.listen(0,'127.0.0.1');
  await once(silent,'listening');
  t.after(()=>{silent.close();});
  await assert.rejects(client.request('https://127.0.0.1:'+(silent.address() as {port:number}).port),denied('OUTBOUND_CONNECT_TIMEOUT'));
  await assert.rejects(client.request(ip+'/slow'),denied('OUTBOUND_TIMEOUT'));
  for (const path of ['/large','/length']) await assert.rejects(client.request(ip+path),denied('OUTBOUND_SIZE'));
});

test('pinned HTTPS verifies the certificate for the URL hostname and sends its SNI', async t => {
  const {createServer: httpsServer} = await import('node:https');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {mkdtemp,readFile,rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const run = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(),'taskcup-outbound-tls-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const cert = join(dir,'server.pem');
  const key = join(dir,'server.key');
  await run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=git.test',
    '-addext','subjectAltName=DNS:git.test','-keyout',key,'-out',cert]);
  const server = httpsServer({key:await readFile(key), cert:await readFile(cert)},(req,res) => res.end(req.headers.host));
  let sni: string | undefined;
  server.on('secureConnection',socket=>{sni=(socket as typeof socket & {servername:string}).servername;});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    const close = once(server,'close');
    server.closeAllConnections();
    server.close();
    await close;
  });
  const port = (server.address() as {port:number}).port;
  const program = `
    const { OutboundClient } = require('./src/core/outbound.ts');
    const client = new OutboundClient(async () => [{address:'127.0.0.1',family:4}]);
    (async () => {
      const ok = await client.request('https://git.test:' + process.env.PORT);
      console.log(ok.body.toString());
      try { await client.request('https://other.test:' + process.env.PORT); }
      catch (err) { console.log(err.getResponse().error.code); }
    })().catch(() => process.exitCode = 1);
  `;
  const {stdout} = await run(process.execPath,['--require','tsx/cjs','-e',program],{
    cwd:join(__dirname,'..'),env:{...process.env,PORT:String(port),OUTBOUND_ALLOWLIST:'127.0.0.1/32',NODE_EXTRA_CA_CERTS:cert},
  });
  assert.deepEqual(stdout.trim().split('\n'),['git.test:'+port,'OUTBOUND_FAILED']);
  assert.equal(sni,'git.test');
});

test('public addresses and explicitly allowed internal subnets retain their exact pinned address', async t => {
  const {outboundConfig,outboundUrl,pinnedAddress} = await import('../src/core/outbound-policy');
  env(t,'OUTBOUND_ALLOWLIST','10.23.4.0/24,fd10:1234::/48,build.test');
  const config = outboundConfig();
  for (const [host,address] of [
    ['public.test','8.8.4.4'],['public.test','2606:4700:4700::1001'],
    ['v4.test','10.23.4.200'],['v6.test','fd10:1234:0:123::5'],['build.test','192.168.99.64'],
  ] as const) {
    const actual = await pinnedAddress(outboundUrl('https://'+host),config,async () => [{address,family:address.includes(':') ? 6 : 4}]);
    assert.equal(actual,address);
  }
});

test('explicit port zero is rejected before resolving or opening a connection', async t => {
  env(t,'OUTBOUND_ALLOWLIST','git.test');
  let lookups = 0;
  const client = new OutboundClient(async () => {
    lookups++;
    return [{address:'127.0.0.1',family:4}];
  });
  for (const port of ['0','000','65536']) {
    await assert.rejects(client.request('http://git.test:'+port),denied('OUTBOUND_ADDRESS'));
  }
  assert.equal(lookups,0);
});

test('fixed-length PUT bodies open after address policy and remain at their original destination', async t => {
  env(t, 'OUTBOUND_ALLOWLIST', '127.0.0.1/32');
  const {url, seen} = await local(t);
  const data = Buffer.from('Шифрованный объект склада');
  let opened = 0;
  const upload = {
    length: data.length,
    open: () => {
      opened++;
      return Readable.from([data.subarray(0, 7), data.subarray(7)]);
    },
  };
  const deniedClient = new OutboundClient(async () => [{address:'169.254.169.254',family:4}]);
  await assert.rejects(deniedClient.request(url, {method:'PUT', upload}), denied('OUTBOUND_ADDRESS'));
  const client = new OutboundClient(async () => [{address:'127.0.0.1',family:4}]);
  await assert.rejects(client.request(url, {method:'PUT', maxRedirects:1, upload}), denied('OUTBOUND_INPUT'));
  assert.equal(opened, 0);
  assert.equal((await client.request(url + '/origin', {method:'PUT', upload})).status, 302);
  assert.equal(opened, 1);
  assert.deepEqual(seen.map(item => [item.path, item.method, item.body]), [['/origin', 'PUT', data.toString()]]);
});

test('a destination saved by name is refused when the name leads to a prohibited address, and kept when it does not resolve',async () => {
  const {outboundUrl,requireSavedDestination} = await import('../src/core/outbound-policy');
  const save = (url:string,address:string) => requireSavedDestination(outboundUrl(url),async () => [{address,family:address.includes(':') ? 6 : 4}]);
  for (const [url,address] of [
    ['http://metadata-via-dns.example.test/','169.254.169.254'],['http://private-via-dns.example.test/','10.0.0.7'],
    ['https://metadata.example.test/','fd00:ec2::254'],['http://localhost:8058/','127.0.0.1'],
  ] as const) await assert.rejects(save(url,address),{status:400},url);
  await save('https://warehouse.example.test/status','93.184.216.34');
  await requireSavedDestination(outboundUrl('https://warehouse.example.test/status'),async () => { throw Error('ENOTFOUND'); });
  await assert.rejects(requireSavedDestination(outboundUrl('http://localhost/'),async () => { throw Error('ENOTFOUND'); }),{status:400});
});
