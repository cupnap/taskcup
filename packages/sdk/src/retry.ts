const maxRetries = 2;
const maxDelayMs = 10_000;
const readMethods = new Set(['GET','HEAD','OPTIONS']);

function retryAfterMs(header:string|null) {
  if (!header) return Infinity;
  if (/^\d+$/.test(header)) return Number(header)*1000;
  if (!/^[A-Za-z]{3,9}[, ]/.test(header)) return Infinity;
  return Math.max(0,Date.parse(header)-Date.now());
}

function wait(ms:number, signal?:AbortSignal|null) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve,reject)=>{
    const timer = setTimeout(()=>{
      signal?.removeEventListener('abort',abort);
      resolve();
    },ms);
    function abort() {
      clearTimeout(timer);
      reject(signal?.reason);
    }
    signal?.addEventListener('abort',abort,{once:true});
  });
}

export async function fetchWithRateLimitRetry(fetchRequest:typeof fetch, url:string|URL, init:RequestInit) {
  const retryable = readMethods.has((init.method ?? 'GET').toUpperCase());
  for (let retries = 0; ; retries++) {
    init.signal?.throwIfAborted();
    const response = await fetchRequest(url,init);
    if (!retryable || response.status!==429 || retries>=maxRetries) return response;
    const delay = retryAfterMs(response.headers.get('Retry-After'));
    if (!(delay<=maxDelayMs)) return response;
    void response.body?.cancel().catch(()=>undefined);
    await wait(delay,init.signal);
  }
}
