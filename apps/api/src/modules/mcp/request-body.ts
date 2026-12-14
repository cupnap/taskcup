import type {IncomingMessage} from 'node:http';
import {RpcError} from './catalog';

export const rpcBodyLimit=1024*1024;
const blockSize=64*1024;

export async function readMcpBody(req:IncomingMessage,limit:number):Promise<unknown>{
  const encoding=req.headers['content-encoding'];
  if(encoding && encoding!=='identity')
    throw new RpcError(-32600,'Unsupported content encoding',415);
  const tooLarge=()=>new RpcError(-32600,'Request body exceeds the permitted size',413);
  const length=Number(req.headers['content-length']);
  if(length>limit) throw tooLarge();
  if(req.destroyed || req.readableEnded) throw new RpcError(-32600,'Request closed');
  return new Promise((resolve,reject)=>{
    const blocks:Buffer[]=[];
    let size=0;
    let free=0;
    const deadline=setTimeout(()=>fail(new RpcError(-32600,'Request body timed out',408)),60_000);
    function cleanup(){
      clearTimeout(deadline);
      req.off('data',receive).off('end',finish).off('aborted',abort).off('error',abort);
    }
    function fail(error:RpcError){
      cleanup();
      req.pause();
      blocks.length=0;
      reject(error);
    }
    function abort(){fail(new RpcError(-32600,'Incomplete request body'));}
    function receive(chunk:Buffer){
      size+=chunk.length;
      if(size>limit){fail(tooLarge());return;}
      // Keep one entry per block even when a sender writes one byte at a time.
      for(let consumed=0;consumed<chunk.length;){
        if(!free){
          const block=Buffer.allocUnsafe(length>0?Math.min(length,blockSize):blockSize);
          blocks.push(block);
          free=block.length;
        }
        const last=blocks[blocks.length-1]!;
        const count=chunk.copy(last,last.length-free,consumed,consumed+free);
        consumed+=count;
        free-=count;
      }
    }
    function finish(){
      cleanup();
      try{
        const bytes=blocks.length===1?blocks[0]!.subarray(0,size):Buffer.concat(blocks,size);
        resolve(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as unknown);
      }catch{reject(new RpcError(-32700,'Invalid JSON'));}
    }
    req.on('data',receive).once('end',finish).once('aborted',abort).once('error',abort);
  });
}
