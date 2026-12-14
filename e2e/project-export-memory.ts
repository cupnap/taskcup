import { readFile, readdir } from 'node:fs/promises';

const cgroup = '/sys/fs/cgroup/';

async function processMemory(pid:string) {
  try {
    const [command,status] = await Promise.all([
      readFile('/proc/'+pid+'/cmdline','utf8'),readFile('/proc/'+pid+'/status','utf8'),
    ]);
    const args = command.split(/[\s\0]+/);
    const name = /^Name:\s*(\S+)/m.exec(status)?.[1];
    const executable = args[0]?.split(/\s/,1)[0]?.split('/').at(-1);
    const type = args.find(arg=>arg.startsWith('--type='))?.slice(7);
    const utility = args.find(arg=>arg.startsWith('--utility-sub-type='))?.slice(19);
    const rollup = await readFile('/proc/'+pid+'/smaps_rollup','utf8').catch(()=>undefined);
    return {pid,role:type ?? executable ?? name,rssKiB:parseInt(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? '0'),
      pssKiB:Number(/^Pss:\s+(\d+)/m.exec(rollup ?? '')?.[1]) || undefined,utility};
  } catch { /* The process exited before it could be sampled. */ }
}

async function snapshot() {
  const [current,stats,events,pids] = await Promise.all([
    readFile(cgroup+'memory.current','utf8'),readFile(cgroup+'memory.stat','utf8'),
    readFile(cgroup+'memory.events','utf8'),readdir('/proc'),
  ]);
  return {bytes:Number(current),stats:stats.match(/^(?:anon|file|file_dirty|file_writeback|sock|kernel) \d+/gm),
    events:events.trim().split('\n'),processes:(await Promise.all(pids.filter(pid=>/^\d+$/.test(pid)).map(processMemory))).filter(Boolean)};
}

export async function watchExportMemory(label:string,download:()=>Promise<void>) {
  const sample = async () => console.log('export-memory',label,JSON.stringify(await snapshot()));
  await sample();
  let sampling = Promise.resolve();
  const interval = setInterval(()=>{ sampling = sampling.then(sample); },1000);
  try { await download(); }
  finally { clearInterval(interval); await sampling; await sample(); }
}
