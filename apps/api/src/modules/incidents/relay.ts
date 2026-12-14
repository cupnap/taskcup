import { taskcupCoercedNumber } from '@taskcup/shared';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {z} from 'zod';
import {OutboundClient} from '../../core/outbound';
import {outboundUrl} from '../../core/outbound-policy';

const maxBytes=256*1024;
type RelayConfig={target:string;signingSecret:string;providerToken:string};
type RelayRequest={headers:Record<string,string>;body:Buffer};
type Forward=(url:string,request:RelayRequest)=>Promise<number>;
const tokenDigest=(token:string)=>createHash('sha256').update(token).digest();
const contentType=/^application\/json(?:\s*;|$)/i;

function reply(res:ServerResponse,status:number) {
  res.writeHead(status,{'cache-control':'no-store','connection':'close',...(status===429||status===503?{'retry-after':'1'}:{})}).end();
}

async function readBody(req:IncomingMessage) {
  if (Number(req.headers['content-length'])>maxBytes) return null;
  const chunks:Buffer[]=[];
  let size=0;
  for await (const data of req.iterator({destroyOnReturn:false})) {
    const chunk=data as Buffer;
    size+=chunk.length;
    if (size>maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}

export function incidentRelay(config:RelayConfig,forward:Forward) {
  const providerDigest=tokenDigest('Bearer '+config.providerToken);
  const server=createServer({requestTimeout:10_000,headersTimeout:5_000},(req,res)=>{
    async function receive() {
      if (req.url!=='/'||req.method!=='POST') return reply(res,404);
      if (!timingSafeEqual(providerDigest,tokenDigest(req.headers.authorization??''))) return reply(res,401);
      if (!contentType.test(req.headers['content-type']??'') || !['identity',undefined].includes(req.headers['content-encoding']))
        return reply(res,415);
      const body=await readBody(req);
      if (!body) return reply(res,413);
      const stamp=String(Math.floor(Date.now()/1000));
      const hmac=createHmac('sha256',config.signingSecret).update(stamp+'.').update(body).digest('hex');
      const status=await forward(config.target,{body,headers:{
        'content-type':'application/json',
        'x-taskcup-incident-timestamp':stamp,
        'x-taskcup-incident-signature':'sha256='+hmac,
      }});
      reply(res,[202,400,413,429,503].includes(status)?status:502);
    }
    void receive().catch(()=>{
      if (!res.headersSent && !res.destroyed) reply(res,503);
    });
  });
  server.maxConnections=64;
  return server;
}

const relaySecret=z.string().min(16).max(512).regex(/^[\x21-\x7e]+$/);

export async function runIncidentRelay() {
  const destination=outboundUrl(process.env.INCIDENT_RELAY_TARGET??'');
  const id=z.string().guid().safeParse(destination.pathname.split('/').at(-1));
  if (destination.protocol!=='https:' || destination.search || destination.hash || !id.success ||
    destination.pathname!=='/api/incidents/hooks/'+id.data) throw Error('Invalid relay target');
  const config={
    target:destination.href,
    signingSecret:relaySecret.parse(process.env.INCIDENT_RELAY_SIGNING_SECRET),
    providerToken:relaySecret.parse(process.env.INCIDENT_RELAY_PROVIDER_TOKEN),
  };
  const port=taskcupCoercedNumber().int().min(1).max(65535).parse(process.env.INCIDENT_RELAY_PORT??3010);
  const outbound=new OutboundClient();
  await outbound.check(config.target);
  const server=incidentRelay(config,async (url,request)=>(await outbound.request(url,{
    ...request,method:'POST',maxRedirects:0,captureBytes:1024,
  })).status);
  server.on('error',()=>{console.error('Incident relay listener failed');process.exitCode=1;});
  server.listen(port,process.env.INCIDENT_RELAY_HOST??'127.0.0.1');
}

if (require.main===module) void runIncidentRelay().catch(()=>{
  console.error('Incident relay configuration is invalid or Taskcup could not be resolved');
  process.exitCode=1;
});
