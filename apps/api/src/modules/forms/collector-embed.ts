import {formSurfaceText, localeDirection, type AppLocale} from '@taskcup/shared';

type Embed = {
  id: string;
  parent: string;
  name: string;
  buttonText: string;
  trigger: 'floating' | 'custom';
  includePageUrl: boolean;
  language: AppLocale;
};

export function renderCollectorEmbed(config:Embed) {
  const serialized=JSON.stringify({
    ...config, direction:localeDirection(config.language), closeLabel:formSurfaceText(config.language).close,
  }).replaceAll('<','\\u003c');
  return `(() => {
  const settings = ${serialized};
  const script = document.currentScript;
  if (!script || window.location.origin !== settings.parent) return;
  const url = new URL(script.src);
  if (url.pathname !== '/api/forms/collector/' + settings.id + '/embed.js') return;
  url.pathname = url.pathname.slice(0, -'/embed.js'.length);
  const registry = window.TaskcupIssueCollector ??= Object.create(null);
  if (Object.hasOwn(registry, settings.id)) return;
  const shadowHost = document.createElement('div');
  const shadow = shadowHost.attachShadow({mode: 'open'});
  shadowHost.lang = settings.language;
  shadowHost.dir = settings.direction;
  const dialog = document.createElement('dialog');
  const close = document.createElement('button');
  const frame = document.createElement('iframe');
  const common = {
    font: '600 14px/1.35 system-ui,sans-serif', border: '1px solid ButtonText',
    borderRadius: '6px', color: 'ButtonText', background: 'ButtonFace', cursor: 'pointer',
  };
  let opener;
  let fieldValues;
  let pageUrl;
  dialog.setAttribute('aria-label', settings.name);
  Object.assign(dialog.style, {
    boxSizing: 'border-box', width: 'min(40rem, calc(100vw - 1rem))',
    maxHeight: 'calc(100dvh - 1rem)', padding: '0', overflow: 'hidden',
    border: '1px solid GrayText', borderRadius: '10px', background: 'Canvas', color: 'CanvasText',
    colorScheme: 'light dark',
  });
  close.type = 'button';
  close.textContent = settings.closeLabel;
  Object.assign(close.style, common, {display: 'block', margin: '.5rem', marginInlineStart: 'auto', padding: '.35rem .7rem'});
  close.addEventListener('click', () => dialog.close());
  frame.title = settings.name;
  frame.referrerPolicy = 'origin';
  Object.assign(frame.style, {display: 'block', width: '100%', height: 'min(40rem, calc(100dvh - 5rem))', border: '0'});
  dialog.append(close, frame);
  shadow.append(dialog);
  const open = (options = {}) => {
    if (dialog.open) return;
    try {
      const input = JSON.stringify(options.fieldValues ?? {});
      if (input.length > 65536) return;
      fieldValues = JSON.parse(input);
    } catch { return; }
    opener = shadow.activeElement ?? document.activeElement;
    pageUrl = settings.includePageUrl ? location.origin + location.pathname : undefined;
    if (!shadowHost.isConnected) document.body.append(shadowHost);
    frame.src = url.href;
    dialog.showModal();
    close.focus();
  };
  dialog.addEventListener('close', () => {
    frame.removeAttribute('src');
    fieldValues = undefined;
    pageUrl = undefined;
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    opener = undefined;
  });
  window.addEventListener('message', (event) => {
    if (!dialog.open || event.origin !== url.origin || event.source !== frame.contentWindow ||
        event.data?.id !== settings.id) return;
    if (event.data.type === 'taskcup.collector.close') dialog.close();
    if (event.data.type === 'taskcup.collector.ready') {
      frame.contentWindow.postMessage({type: 'taskcup.collector.init', id: settings.id, fieldValues}, url.origin);
    }
    if (event.data.type === 'taskcup.collector.environment') {
      frame.contentWindow.postMessage({type: 'taskcup.collector.context', id: settings.id, pageUrl}, url.origin);
    }
  });
  registry[settings.id] = Object.freeze({open, close: () => dialog.close()});
  if (settings.trigger === 'floating') {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = settings.buttonText;
    button.setAttribute('aria-haspopup', 'dialog');
    Object.assign(button.style, common, {
      position: 'fixed', right: '1rem', bottom: '1rem', zIndex: '2147483000',
      maxWidth: 'calc(100% - 2rem)', padding: '.6rem .9rem', colorScheme: 'light dark',
    });
    button.addEventListener('click', () => open());
    shadow.append(button);
    if (document.body) document.body.append(shadowHost);
    else document.addEventListener('DOMContentLoaded', () => document.body.append(shadowHost), {once: true});
  }
})();`;
}
