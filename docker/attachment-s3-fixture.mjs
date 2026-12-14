import {createHash, createHmac} from 'node:crypto';
import {createServer} from 'node:http';

const testKey = 'local-taskcup-key';
const testSecret = 'local-taskcup-secret-for-s3-fixture';
const emptyHash = createHash('sha256').digest('hex');
const sign = (key, value) => createHmac('sha256', key).update(value).digest();
const objects = new Map();
const requests = new Map();
let mode = 'online';
let releaseResponse;

function validSignature(req, hash) {
  const expected = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,SignedHeaders=([a-z0-9;-]+),Signature=([a-f0-9]{64})$/;
  const parsed = expected.exec(req.headers.authorization ?? '');
  if (!parsed || parsed[1] !== testKey || req.headers['x-amz-content-sha256'] !== hash) return false;
  const [, , day, region, signed, given] = parsed;
  const date = req.headers['x-amz-date'];
  if (!date?.startsWith(day) || region !== 'us-east-1') return false;
  const canonicalHeaders = signed.split(';').map(name => name + ':' + req.headers[name] + '\n').join('');
  const canonical = [req.method, req.url, '', canonicalHeaders, signed, hash].join('\n');
  const scope = [day, region, 's3', 'aws4_request'].join('/');
  const message = ['AWS4-HMAC-SHA256', date, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
  const dayKey = sign('AWS4' + testSecret, day);
  const signingKey = sign(sign(sign(dayKey, region), 's3'), 'aws4_request');
  return sign(signingKey, message).toString('hex') === given;
}

createServer(async (req, res) => {
  if (req.url === '/health') return res.end('ok');
  if (req.url?.startsWith('/test/')) {
    const [, , name, path] = req.url.split('/');
    switch (name) {
      case 'offline':
      case 'online':
      case 'drop':
      case 'hold':
        mode = name;
        if (name !== 'hold') releaseResponse?.();
        return res.end('ok');
      case 'object':
        return res.end(objects.get(decodeURIComponent(path)));
      case 'requests':
        return res.end(JSON.stringify(requests.get(decodeURIComponent(path)) ?? []));
      default:
        res.statusCode = 404;
        return res.end();
    }
  }
  const path = req.url;
  const methods = requests.get(path) ?? [];
  methods.push(req.method);
  requests.set(path, methods);
  const parts = [];
  try {
    for await (const chunk of req) parts.push(chunk);
  } catch {
    return;
  }
  const body = Buffer.concat(parts);
  const hash = req.method === 'PUT' ? createHash('sha256').update(body).digest('hex') : emptyHash;
  if (!validSignature(req, hash)) {
    res.writeHead(403, {'content-type': 'application/xml'});
    return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
  }
  if (mode === 'offline') {
    res.writeHead(503, {'content-type': 'application/xml'});
    return res.end('<Error><Code>ServiceUnavailable</Code></Error>');
  }
  switch (req.method) {
    case 'PUT':
      if (Number(req.headers['content-length']) !== body.length || req.headers['content-type'] !== 'application/octet-stream') {
        res.writeHead(400).end();
        return;
      }
      objects.set(path, body);
      if (mode === 'drop') return res.destroy();
      if (mode === 'hold') await new Promise(resolve => { releaseResponse = resolve; });
      res.writeHead(200, {etag: '"' + createHash('md5').update(body).digest('hex') + '"'}).end();
      return;
    case 'DELETE':
      objects.delete(path);
      res.writeHead(204).end();
      return;
    case 'GET': {
      const object = objects.get(path);
      if (!object) return res.writeHead(404).end();
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      if (!range || Number(range[2]) >= object.length) return res.writeHead(416).end();
      const [, start, end] = range;
      const data = object.subarray(Number(start), Number(end) + 1);
      return res.writeHead(206, {
        'content-range': 'bytes ' + start + '-' + end + '/' + object.length,
        'content-length': data.length,
        'content-type': 'application/octet-stream',
      }).end(data);
    }
    default:
      return res.writeHead(405).end();
  }
}).listen(9010, '0.0.0.0');
