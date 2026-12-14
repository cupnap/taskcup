import { RequestError } from '../../client';

const scope = '/project-archive-download/';
const handoffMs = 10_000;
const progressMs = 100_000;
const interrupted = () => new RequestError('SITE_PROJECT_EXPORT_INTERRUPTED',409);
let downloadFrame:HTMLIFrameElement|undefined;

function untilActive(worker:ServiceWorker,signal:AbortSignal) {
  return new Promise<ServiceWorker>((resolve,reject)=>{
    function finish() {
      worker.removeEventListener('statechange',update);
      signal.removeEventListener('abort',cancel);
    }
    function cancel() { finish(); reject(interrupted()); }
    function update() {
      if (worker.state==='activated') { finish(); resolve(worker); }
      if (worker.state==='redundant') cancel();
    }
    worker.addEventListener('statechange',update);
    signal.addEventListener('abort',cancel,{once:true});
    if (signal.aborted) cancel();
    else update();
  });
}

export async function archiveDownloadWorker(signal:AbortSignal) {
  if (!navigator.serviceWorker || typeof AbortSignal.any!=='function') return;
  try {
    const deadline = AbortSignal.any([signal,AbortSignal.timeout(handoffMs)]);
    const timeout = new Promise<never>((_resolve,reject)=>{
      deadline.addEventListener('abort',()=>reject(interrupted()),{once:true});
    });
    const existing = await Promise.race([navigator.serviceWorker.getRegistration(scope),timeout]);
    // getRegistration also matches broader scopes, including the offline
    // worker at the site root. The archive protocol uses its own worker.
    const registration = existing?.scope === location.origin + scope ? existing
      : await Promise.race([navigator.serviceWorker.register(scope+'worker.js',{scope}),timeout]);
    const worker = registration.active ?? registration.waiting ?? registration.installing;
    if (worker) return await untilActive(worker,deadline);
  } catch { signal.throwIfAborted(); }
}

export async function saveArchiveStream(worker:ServiceWorker,url:string,signal:AbortSignal) {
  signal.throwIfAborted();
  const id = crypto.randomUUID();
  const channel = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = scope+id;
  let timeout:ReturnType<typeof setTimeout>|undefined;
  let cancel:()=>void = ()=>undefined;
  let handedOff = false;
  function unexpectedNavigation() {
    // An attachment never replaces the frame's document. A stale worker,
    // SPA fallback or browser error page can commit a document instead.
    try { if (frame.contentWindow?.location.href==='about:blank') return; }
    catch { /* A browser error document is not readable from this page. */ }
    cancel();
  }
  frame.addEventListener('load',unexpectedNavigation);
  try {
    await new Promise<void>((resolve,reject)=>{
      cancel = () => {
        channel.port1.postMessage('cancel');
        reject(interrupted());
      };
      function deadline(ms:number) {
        clearTimeout(timeout);
        timeout = setTimeout(cancel,ms);
      }
      signal.addEventListener('abort',cancel,{once:true});
      window.addEventListener('pagehide',cancel,{once:true});
      deadline(handoffMs);
      channel.port1.onmessage = ({data}) => {
        switch (data) {
          case 'ready':
            downloadFrame?.remove();
            document.body.append(frame);
            downloadFrame = frame;
            break;
          case 'started':
          case 'progress': deadline(progressMs); break;
          case 'complete':
            handedOff = true;
            resolve();
            break;
          default: reject(typeof data?.code==='string' && typeof data.status==='number'
            ? new RequestError(data.code,data.status) : interrupted());
        }
      };
      worker.postMessage({id,url},[channel.port2]);
    });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort',cancel);
    window.removeEventListener('pagehide',cancel);
    frame.removeEventListener('load',unexpectedNavigation);
    channel.port1.close();
    // The browser may still be promoting the navigation to a download even
    // when it has received the entire response. Keep its frame alive.
    if (!handedOff) {
      frame.remove();
      if (downloadFrame===frame) downloadFrame = undefined;
    }
  }
}
