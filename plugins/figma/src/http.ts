import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {FigmaIntegration,object} from './integration.ts';

const bridgePath='/bridge/designs.state';
const lifecyclePaths=new Set(['installed','updated','enabled','disabled','uninstalled'].map(event=>'/lifecycle/'+event));
const runtimePath='/runtime/design-sync';
const protectedPaths=new Set(['/events','/figma/events',bridgePath,runtimePath,...lifecyclePaths]);
const bodyLimit=1048576;

export type Asset={content:string;type:string;csp:string};

class BadPayload extends Error {}
async function body(req:IncomingMessage) {
  const chunks:Buffer[]=[];
  let size=0;
  for await (const chunk of req) {
    const bytes=Buffer.from(chunk);
    size+=bytes.length;
    if (size>bodyLimit) throw new BadPayload();
    chunks.push(bytes);
  }
  const raw=Buffer.concat(chunks,size);
  try {
    const value=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));
    if (!value) throw new BadPayload();
    return {raw,value};
  } catch {throw new BadPayload();}
}

const errors:Record<number,{code:string;message:string}>={
  400:{code:'INVALID_INPUT',message:'Invalid Figma plugin request'},
  401:{code:'UNAUTHENTICATED',message:'The plugin signature could not be verified'},
  404:{code:'NOT_FOUND',message:'Resource not found'},
  405:{code:'METHOD_NOT_ALLOWED',message:'Method not allowed'},
  409:{code:'CONFLICT',message:'Plugin installation already exists'},
  503:{code:'FIGMA_UNAVAILABLE',message:'The synchronization service is temporarily unavailable'},
};

function send(res:ServerResponse,status:number,body?:object) {
  const data=body ?? (errors[status] && {error:errors[status]});
  if (data) res.setHeader('Content-Type','application/json');
  res.writeHead(status).end(data ? JSON.stringify(data) : undefined);
}

function addHeaders(response:ServerResponse) {
  response.setHeader('Cache-Control','no-store');
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Referrer-Policy','no-referrer');
}

export function figmaServer(integration:Pick<FigmaIntegration,'lifecycle'|'taskcupEvent'|'figmaEvent'|'designState'|'synchronize'>,assets:ReadonlyMap<string,Asset>) {
  return createServer(async (req,res)=>{
    addHeaders(res);
    const path=req.url??'';
    try {
      if (req.method==='GET') {
        if (path==='/health') {send(res,204);return;}
        const asset=assets.get(path);
        if (!asset) {send(res,404);return;}
        res.setHeader('Content-Security-Policy',asset.csp);
        res.setHeader('Access-Control-Allow-Origin','null');
        res.writeHead(200,{'Content-Type':asset.type}).end(asset.content);
        return;
      }
      if (!protectedPaths.has(path)) {send(res,404);return;}
      if (path===bridgePath) {
        if (req.headers.origin==='null') {
          res.setHeader('Access-Control-Allow-Origin','null');
          res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
          res.setHeader('Access-Control-Allow-Methods','POST');
        }
        if (req.method==='OPTIONS') {send(res,204);return;}
      }
      if (req.method!=='POST') {send(res,405);return;}
      const {raw,value}=await body(req);
      const signature=String(req.headers['x-taskcup-signature']??'');
      if (path===bridgePath) {
        const state=integration.designState(String(req.headers.authorization??''),value);
        if (state) send(res,200,state);
        else send(res,404);
      } else if (path===runtimePath) send(res,await integration.synchronize(value,raw,signature));
      else if (path==='/figma/events') send(res,await integration.figmaEvent(value));
      else if (path==='/events') send(res,await integration.taskcupEvent(value,raw,signature));
      else send(res,await integration.lifecycle(path,value,raw,signature,String(req.headers['x-taskcup-install-proof']??'')));
    } catch (error) {
      if (!res.headersSent) send(res,error instanceof BadPayload?400:503);
    }
  });
}
