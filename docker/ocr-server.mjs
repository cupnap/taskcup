// Text recognition for DLP scans of images. Runs in its own container without outside network.
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';

const maxBytes = Number(process.env.OCR_MAX_BYTES ?? 15_000_000);
const timeoutMs = Number(process.env.OCR_TIMEOUT_MS ?? 20_000);

function recognize(image) {
  return new Promise((resolve,reject)=>{
    const child = spawn('tesseract',['stdin','stdout','-l','eng+rus'],{stdio:['pipe','pipe','ignore']});
    const timer = setTimeout(()=>child.kill('SIGKILL'),timeoutMs);
    const output = [];
    child.stdout.on('data',chunk=>output.push(chunk));
    child.on('error',reject);
    child.on('close',code=>{
      clearTimeout(timer);
      if (code===0) resolve(Buffer.concat(output).toString('utf8').slice(0,2_000_000));
      else reject(new Error('Recognition failed'));
    });
    child.stdin.on('error',()=>undefined);
    child.stdin.end(image);
  });
}

createServer((req,res)=>{
  if (req.method!=='POST' || req.url!=='/ocr') return res.writeHead(404).end();
  const chunks = [];
  let size = 0;
  req.on('data',chunk=>{
    size += chunk.length;
    if (size>maxBytes) { res.writeHead(413).end(); req.destroy(); } else chunks.push(chunk);
  });
  req.on('end',async ()=>{
    if (res.writableEnded) return;
    try {
      const text = await recognize(Buffer.concat(chunks));
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text}));
    } catch {
      res.writeHead(422,{'content-type':'application/json'}).end(JSON.stringify({error:'unreadable'}));
    }
  });
}).listen(Number(process.env.PORT ?? 8085),'0.0.0.0');
