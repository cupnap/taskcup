import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const start = () => spawn(process.execPath,['--import','tsx','src/main.ts'],{cwd:'/work/apps/api',stdio:'inherit'});
let api = start();
const server = createServer(async (req,res)=>{
  if (req.method==='POST' && req.url==='/restart') {
    const exited = once(api,'exit');
    api.kill('SIGKILL');
    await exited;
    api = start();
    res.writeHead(204).end();
  } else if (req.method==='GET' && req.url==='/archive-spool') {
    const entries = await readdir(join(process.env.SITE_RESTORE_UPLOAD_DIR,'taskcup-project-downloads')).catch(error=>{
      if (error.code==='ENOENT') return [];
      throw error;
    });
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(entries.length));
  } else res.writeHead(404).end();
});
server.listen(3090,'0.0.0.0');
