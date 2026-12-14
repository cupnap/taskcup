// A static worker keeps registration scoped to this directory in development and production.
const pending = new Map();
const scope = new URL(self.registration.scope);
const idPattern = /^[a-f0-9-]{36}$/;
const archivePath = /^\/api\/projects\/[a-fA-F0-9-]{36}\/site-export\/archive\?mode=(?:project|configuration)&stream=true$/;
const dispositionPattern = /^attachment; filename="taskcup-[A-Z][A-Z0-9_]{1,254}-(?:project|configuration)\.ndjson"$/;
const interruptedCode = 'SITE_PROJECT_EXPORT_INTERRUPTED';
const idleMs = 90_000;
const chunkBytes = 64 * 1024;

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

self.addEventListener('message', event => {
  const {id,url} = event.data ?? {};
  const [port] = event.ports;
  if (!port || !idPattern.test(id) || !archivePath.test(url) || pending.has(id)) return;
  event.waitUntil(new Promise(resolve => {
    function remove() {
      clearTimeout(timer);
      pending.delete(id);
      resolve();
    }
    function cancel() { remove(); port.close(); }
    const timer = setTimeout(cancel,10_000);
    port.onmessage = ({data}) => { if (data==='cancel') cancel(); };
    pending.set(id, event => { remove(); return archiveResponse(url,port,event.handled); });
    port.postMessage('ready');
  }));
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.mode!=='navigate' || event.request.method!=='GET' || url.origin!==scope.origin || url.search) return;
  const id = url.pathname.slice(scope.pathname.length);
  if (!url.pathname.startsWith(scope.pathname) || !idPattern.test(id)) return;
  if (event.request.headers.has('Range')) {
    event.respondWith(new Response(null,{status:416,headers:{'Accept-Ranges':'none'}}));
    return;
  }
  event.respondWith(pending.get(id)?.(event) ?? new Response(null,{status:410}));
});

function exportError(code=interruptedCode,status=409) {
  return Object.assign(new Error(code),{code,status});
}

async function checkResponse(response) {
  if (!response.ok) {
    if (response.status>=400 && response.status<500 && response.headers.get('Content-Type')?.startsWith('application/json')) {
      const data = await response.json().catch(()=>undefined);
      if (typeof data?.error?.code==='string' && /^[A-Z0-9_]{1,100}$/.test(data.error.code))
        throw exportError(data.error.code,response.status);
    }
    throw exportError();
  }
  const disposition = response.headers.get('Content-Disposition');
  if (!dispositionPattern.test(disposition) || !response.body || response.headers.get('Content-Type')?.split(';',1)[0]!=='application/x-ndjson')
    throw exportError();
  return disposition;
}

function checkTrailer(tail,lines) {
  const end = tail.byteLength-1;
  if (tail[end]!==10) throw exportError();
  const start = tail.lastIndexOf(10,end-1);
  if (start<0) throw exportError();
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(tail.subarray(start+1,end))); }
  catch { throw exportError(); }
  const error = value?.error;
  if (error && Object.keys(value).length===1 && Object.keys(error).length===2 && typeof error.message==='string' &&
      (error.code==='SITE_PROJECT_EXPORT_CHANGED' || error.code===interruptedCode)) throw exportError(error.code);
  if (value?.end!==true || Object.keys(value).length!==2 || value.records!==lines-2 || value.records<0 || value.records>2147483647)
    throw exportError();
}

async function* verifiedChunks(body,progress) {
  // Pass the older of two buffers to fetch only when the response consumer
  // requests another chunk. The zero-watermark response never reads ahead.
  // Keep the last chunk until the source EOF and marker have been validated.
  const reader = body.getReader({mode:'byob'});
  let buffer = new Uint8Array(chunkBytes);
  const tail = new Uint8Array(4096);
  let tailLength = 0;
  let pendingChunk;
  let lines = 0;
  try {
    for (;;) {
      const {done,value:bytes} = await reader.read(buffer);
      if (done) break;
      progress();
      for (let offset=bytes.indexOf(10);offset!==-1;offset=bytes.indexOf(10,offset+1)) lines++;
      const suffix = bytes.subarray(Math.max(0,bytes.length-tail.length));
      const keep = Math.min(tailLength,tail.length-suffix.length);
      tail.copyWithin(0,tailLength-keep,tailLength);
      tail.set(suffix,keep);
      tailLength = keep+suffix.length;
      const preceding = pendingChunk;
      pendingChunk = bytes;
      if (preceding) yield preceding;
      buffer = new Uint8Array(preceding?.buffer.byteLength===chunkBytes ? preceding.buffer : chunkBytes);
    }
    checkTrailer(tail.subarray(0,tailLength),lines);
    if (pendingChunk) yield pendingChunk;
  } finally {
    await reader.cancel().catch(()=>undefined);
    reader.releaseLock();
  }
}

async function archiveResponse(url,port,handled) {
  const transfer = new AbortController();
  let idle;
  let lastActivity = performance.now();
  let lastNotice = 0;
  let ended = false;
  let output;
  let chunks;
  function finish(error) {
    if (ended) return;
    ended = true;
    clearTimeout(idle);
    transfer.abort();
    port.postMessage(error ? {code:error.code ?? interruptedCode,status:error.status ?? 409} : 'complete');
    port.close();
    void chunks?.return().catch(()=>undefined);
  }
  function cancel() {
    const error = exportError();
    output?.error(error);
    finish(error);
  }
  function checkIdle() {
    const remaining = idleMs-(performance.now()-lastActivity);
    if (remaining<=0) cancel();
    else idle = setTimeout(checkIdle,remaining);
  }
  function progress() {
    lastActivity = performance.now();
    if (lastActivity-lastNotice>=5000) {
      lastNotice = lastActivity;
      port.postMessage('progress');
    }
  }
  port.onmessage = ({data}) => { if (data==='cancel') cancel(); };
  port.postMessage('started');
  idle = setTimeout(checkIdle,idleMs);
  try {
    const response = await fetch(url,{credentials:'same-origin',redirect:'error',cache:'no-store',signal:transfer.signal});
    const disposition = await checkResponse(response);
    chunks = verifiedChunks(response.body,progress);
    let first = await chunks.next();
    transfer.signal.throwIfAborted();
    const stream = new ReadableStream({
      start(controller) { output = controller; },
      async pull(controller) {
        try {
          await handled;
          const chunk = first ?? await chunks.next();
          first = undefined;
          if (ended) return;
          if (chunk.done) { controller.close(); finish(); }
          else controller.enqueue(chunk.value);
        } catch (error) {
          if (ended) return;
          controller.error(error);
          finish(error);
        }
      },
      cancel() { finish(exportError()); },
    },{highWaterMark:0});
    return new Response(stream,{headers:{
      'Content-Type':'application/x-ndjson','Content-Disposition':disposition,'Cache-Control':'private, no-store',
      'X-Content-Type-Options':'nosniff','Accept-Ranges':'none',
    }});
  } catch (error) {
    finish(error);
    return new Response(null,{status:204});
  }
}
