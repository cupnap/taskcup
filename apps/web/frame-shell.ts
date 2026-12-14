import {randomBytes} from 'node:crypto';

export const attachmentFramePath = '/attachment-frame';
const grants = {pdf: 'worker-src blob:', image: 'img-src blob:', video: 'media-src blob:'} as const;

const loader = `(() => {
  const nonce = document.currentScript.nonce;
  let started = false;
  addEventListener('message', async event => {
    const data = event.data;
    if (started || event.source !== parent || !data || data.type !== 'taskcup-frame') return;
    started = true;
    document.documentElement.lang = String(data.locale);
    const style = document.createElement('style');
    style.nonce = nonce;
    style.textContent = String(data.style);
    document.head.append(style);
    document.body.innerHTML = String(data.body);
    const url = URL.createObjectURL(new Blob([String(data.script)], {type: 'text/javascript'}));
    try { await import(url); } finally { URL.revokeObjectURL(url); }
    parent.postMessage('taskcup-frame-ready', '*');
  });
})()`;

export function frameShell(url: string | undefined) {
  const kind = new RegExp('^' + attachmentFramePath + '\\?kind=(pdf|image|video)$').exec(url ?? '')?.[1] as keyof typeof grants | undefined;
  if (!kind) return undefined;
  const nonce = randomBytes(18).toString('base64');
  return {
    policy: "default-src 'none'; script-src 'nonce-" + nonce + "' blob:; style-src 'nonce-" + nonce + "'; " + grants[kind] +
      "; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts",
    body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '</head><body><script nonce="' + nonce + '">' + loader + '</script></body></html>',
  };
}
