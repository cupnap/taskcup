// One short-lived child process per document. The V8 heap flag does not bound array buffers,
// so the parent also watches the child's resident memory and stops it well below the container
// limit: a hostile document then fails alone instead of taking the service down with it.
import {spawn} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';

const pageSize = 4096;
const outputLimit = 16_000_000;

function resident(pid) {
  try {
    return Number(readFileSync('/proc/'+pid+'/statm','utf8').split(' ')[1])*pageSize;
  } catch {
    return 0;
  }
}

// The kernel picks this child first if the container still runs out of memory.
function sacrificeFirst(pid) {
  try { writeFileSync('/proc/'+pid+'/oom_score_adj','1000'); } catch { /* not available outside Linux */ }
}

export function runIsolated({args,input,timeoutMs,rssLimitBytes,pollMs=5}) {
  return new Promise(resolve=>{
    const child = spawn(process.execPath,args,{stdio:['pipe','pipe','ignore'],env:{NODE_ENV:'production'}});
    const output = [];
    let size = 0;
    let stopped;
    const stop = reason => { if (!stopped) { stopped = reason; child.kill('SIGKILL'); } };
    if (child.pid) sacrificeFirst(child.pid);
    const timer = setTimeout(()=>stop('timeout'),timeoutMs);
    const watch = setInterval(()=>{ if (child.pid && resident(child.pid)>rssLimitBytes) stop('limitsExceeded'); },pollMs);
    const finish = result => { clearTimeout(timer); clearInterval(watch); resolve(result); };
    child.stdout.on('data',chunk=>{ size += chunk.length; if (size>outputLimit) stop('tooLarge'); else output.push(chunk); });
    child.stdin.on('error',()=>undefined);
    child.on('error',()=>finish({ok:false,reason:'extractorUnavailable'}));
    child.on('close',(code,signal)=>{
      if (stopped) return finish({ok:false,reason:stopped});
      try {
        finish(JSON.parse(Buffer.concat(output).toString('utf8')));
      } catch {
        // Without a reply the child died on its own: the V8 heap limit aborts it, the kernel OOM killer kills it.
        finish({ok:false,reason:signal==='SIGABRT' || signal==='SIGKILL' || code===134 ? 'limitsExceeded' : 'parseError'});
      }
    });
    child.stdin.end(input);
  });
}
