const entities: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

export function escapeMarkup(value: string) {
  return value.replace(/[&<>"']/g, char => entities[char]!);
}

export function frameDocument({locale, body, style}: {locale: string; body: string; style: string}) {
  const random = crypto.getRandomValues(new Uint8Array(16));
  const nonce = Array.from(random, value => value.toString(16).padStart(2, '0')).join('');
  const policy = "default-src 'none'; form-action 'none'; base-uri 'none'; style-src 'nonce-" + nonce + "';";
  return '<!doctype html><html lang="' + escapeMarkup(locale) + '"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' + escapeMarkup(policy) + '">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<style nonce="' + nonce + '">' + style + '</style></head><body>' + body + '</body></html>';
}

export type FrameKind = 'pdf' | 'image' | 'video';
export type FramePayload = {locale: string; style: string; body: string; script: string};
export const frameUrl = (kind: FrameKind) => '/attachment-frame?kind=' + kind;

export function openFrame(frame: Window, payload: FramePayload, ready: () => void) {
  const listen = (event: MessageEvent) => {
    if (event.source !== frame || event.data !== 'taskcup-frame-ready') return;
    window.removeEventListener('message', listen);
    ready();
  };
  window.addEventListener('message', listen);
  frame.postMessage({type: 'taskcup-frame', ...payload}, '*');
  return () => window.removeEventListener('message', listen);
}
