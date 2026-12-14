import {formUploadCaptchaHeader} from '@taskcup/shared';

export const collectorFrameScript=`
const form = document.querySelector('form');
const status = document.querySelector('[role=status]');
const button = form.querySelector('button[type=submit]');
const fields = Array.from(form.querySelectorAll('[data-field]'), (element) => ({
  element, id: element.dataset.field, kind: element.dataset.kind,
  condition: JSON.parse(element.dataset.condition || 'null'),
}));
const path = location.pathname.replace(/\\/$/, '');
const formId = form.dataset.formId;
const parentOrigin = form.dataset.parent;
const consent = form.querySelector('[name=environmentConsent]');
const edited = new Set();
let prefilled = false;
let resolveContext;

function safePageUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === parentOrigin && !url.username && !url.password && url.pathname.length <= 1500) {
      return url.origin + url.pathname;
    }
  } catch {}
}

function browser() {
  const agent = navigator.userAgent;
  if (/Edg(?:e|A|iOS)?\\//.test(agent)) return 'Edge';
  if (/OPR\\//.test(agent)) return 'Opera';
  if (/Firefox\\/|FxiOS\\//.test(agent)) return 'Firefox';
  if (/Chrome\\/|CriOS\\//.test(agent)) return 'Chrome';
  if (/Safari\\//.test(agent)) return 'Safari';
  return 'Other';
}

function operatingSystem() {
  const agent = navigator.userAgent;
  if (/Android/.test(agent)) return 'Android';
  if (/iPhone|iPad|iPod/.test(agent)) return 'iOS';
  if (/Windows/.test(agent)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(agent)) return 'macOS';
  if (/CrOS/.test(agent)) return 'ChromeOS';
  if (/Linux/.test(agent)) return 'Linux';
  return 'Other';
}

function consentedPageUrl() {
  const fallback = safePageUrl(document.referrer);
  if (window.parent === window) return Promise.resolve(fallback);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolveContext(), 500);
    resolveContext = value => {
      clearTimeout(timer);
      resolveContext = undefined;
      resolve(value ?? fallback);
    };
    window.parent.postMessage({type: 'taskcup.collector.environment', id: formId}, parentOrigin);
  });
}

async function environment() {
  if (!consent?.checked) return undefined;
  const enabled = key => !!form.querySelector('[data-environment=' + key + ']');
  const pageUrl = enabled('pageUrl') ? await consentedPageUrl() : undefined;
  if (!consent.checked) return undefined;
  return {
    consent: true,
    pageUrl,
    browser: enabled('browser') ? browser() : undefined,
    os: enabled('os') ? operatingSystem() : undefined,
  };
}

function read(field) {
  if (field.kind === 'cascade') {
    const [parent,child] = field.element.querySelectorAll('select');
    return parent.value ? [parent.value,child.value].filter(Boolean) : undefined;
  }
  if (field.kind === 'table') {
    return Array.from(field.element.querySelectorAll('[data-table-row]'), row =>
      Array.from(row.querySelectorAll('input'), cell => cell.value)).filter(row => row.some(Boolean));
  }
  const inputs = [...field.element.querySelectorAll('input, textarea, select')];
  const first = inputs[0];
  if (!first || field.kind === 'section' || field.kind === 'attachment') return undefined;
  if (field.kind === 'radio') return inputs.find(item => item.checked)?.value;
  if (field.kind === 'checkboxes') return inputs.filter(item => item.checked).map(item => item.value);
  if (first.multiple) return Array.from(first.selectedOptions, option => option.value);
  if (first.value === '') return undefined;
  if (field.kind === 'labels') return first.value.split(',').map(value => value.trim()).filter(Boolean);
  if (field.kind === 'boolean') return first.value === 'true';
  if (field.kind === 'number') return Number(first.value);
  return first.value;
}

function cascadeChoices(field) {
  const [parent,child] = field.element.querySelectorAll('select');
  let hasChildren = false;
  for (const option of child.options) {
    if (!option.value) continue;
    const available = option.dataset.choiceParent === parent.value;
    option.hidden = !available;
    option.disabled = !available;
    if (!available && option.selected) child.value = '';
    if (available) hasChildren = true;
  }
  child.disabled = !hasChildren || field.element.hidden;
}

function refreshVisibility() {
  const answers = {};
  for (const field of fields) {
    const rule = field.condition;
    const answer = rule && Object.hasOwn(answers, rule.fieldId) ? answers[rule.fieldId] : undefined;
    const values = answer == null ? [] : [].concat(answer).map(String);
    const visible = !rule || (rule.mode === 'all' ? rule.values.every(value => values.includes(value)) :
      rule.values.some(value => values.includes(value)));
    field.element.hidden = !visible;
    for (const control of field.element.querySelectorAll('input, textarea, select, button')) control.disabled = !visible;
    if (field.kind === 'cascade') cascadeChoices(field);
    if (visible) answers[field.id] = read(field);
  }
  return answers;
}

function addRow(field) {
  const body = field.element.querySelector('tbody');
  if (body.rows.length >= 100) return;
  body.append(field.element.querySelector('template').content.cloneNode(true));
  return body.lastElementChild;
}

function prefill(fieldValues) {
  if (prefilled || !fieldValues || typeof fieldValues !== 'object') return;
  prefilled = true;
  for (const field of fields) {
    if (edited.has(field.id) || !Object.hasOwn(fieldValues, field.id)) continue;
    const value = fieldValues[field.id];
    if (value == null || field.kind === 'attachment' || field.kind === 'section') continue;
    if (field.kind === 'cascade') {
      if (!Array.isArray(value)) continue;
      const [parent,child] = field.element.querySelectorAll('select');
      if (typeof value[0] === 'string') parent.value = value[0];
      cascadeChoices(field);
      if (typeof value[1] === 'string' &&
          Array.from(child.options).some(option => option.value === value[1] && !option.disabled)) child.value = value[1];
      continue;
    }
    if (field.kind === 'table') {
      if (!Array.isArray(value)) continue;
      field.element.querySelector('tbody').replaceChildren();
      for (const cells of value.slice(0,100)) {
        if (!Array.isArray(cells)) continue;
        const row = addRow(field);
        row?.querySelectorAll('input').forEach((cell, index) => {
          if (typeof cells[index] === 'string') cell.value = cells[index].slice(0,1000);
        });
      }
      continue;
    }
    const choices = [].concat(value).filter(item => typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number').map(String);
    for (const input of field.element.querySelectorAll('input, textarea, select')) {
      if (input.type === 'radio' || input.type === 'checkbox') input.checked = choices.includes(input.value);
      else if (input.multiple) {
        for (const option of input.options) option.selected = choices.includes(option.value);
      } else if (field.kind === 'labels') input.value = choices.join(', ').slice(0,2000);
      else if (choices.length === 1) input.value = choices[0].slice(0,20000);
    }
  }
  refreshVisibility();
}

if (window.parent !== window) {
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin !== parentOrigin || event.data?.id !== formId) return;
    if (event.data.type === 'taskcup.collector.init') prefill(event.data.fieldValues);
    if (event.data.type === 'taskcup.collector.context') {
      const value = typeof event.data.pageUrl === 'string' ? safePageUrl(event.data.pageUrl) : undefined;
      resolveContext?.(value);
    }
  });
  window.parent.postMessage({type: 'taskcup.collector.ready', id: formId}, parentOrigin);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') window.parent.postMessage({type: 'taskcup.collector.close', id: formId}, parentOrigin);
  });
}

for (const field of fields.filter(item => item.kind === 'table')) {
  addRow(field);
  field.element.addEventListener('click', event => {
    if (event.target.matches('[data-add-row]')) addRow(field)?.querySelector('input')?.focus();
    if (event.target.matches('[data-remove-row]')) {
      event.target.closest('[data-table-row]').remove();
      field.element.querySelector('[data-add-row]').focus();
    }
  });
}
form.addEventListener('input', event => {
  const field = event.target.closest('[data-field]');
  if (field) edited.add(field.dataset.field);
  refreshVisibility();
});
refreshVisibility();

async function ask(url, body, captcha) {
  const multipart = body instanceof FormData;
  const response = await fetch(path + url, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: {'x-taskcup-collector':form.dataset.collectorGrant,...(!multipart && {'content-type':'application/json'}),
      ...(captcha && {'${formUploadCaptchaHeader}':JSON.stringify(captcha)})},
    body: multipart ? body : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(response.status === 400 || response.status === 413 ? 'invalid' : 'unavailable');
  return response.json();
}

function solve(challenge) {
  const worker = new Worker('/api/forms/collector/proof.js');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(reject, new Error('unavailable')), 120000);
    function finish(callback, result) {
      clearTimeout(timer);
      worker.terminate();
      callback(result);
    }
    worker.onmessage = ({data}) => data.error
      ? finish(reject, new Error('unavailable'))
      : finish(resolve, {challenge:challenge.challenge,nonce:data.nonce});
    worker.onerror = () => finish(reject, new Error('unavailable'));
    worker.postMessage({salt:challenge.salt,difficulty:challenge.difficulty});
  });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (button.disabled) return;
  const body = {
    version: Number(form.dataset.version), answers: refreshVisibility(), email: form.elements.responseEmail.value,
  };
  const files = new FormData();
  for (const field of fields) {
    if (field.kind !== 'attachment' || field.element.hidden) continue;
    for (const file of field.element.querySelector('input').files) files.append(field.id, file);
  }
  button.disabled = true;
  status.textContent = form.dataset.checking;
  try {
    const captcha = await solve(await ask('/captcha', {}));
    body.environment = await environment();
    if (files.keys().next().done) await ask('/submit', {...body, captcha});
    else {
      files.append('submission', JSON.stringify(body));
      await ask('/submit-with-files', files, captcha);
    }
    status.textContent = form.dataset.submitted;
    form.hidden = true;
  } catch (error) {
    status.textContent = error.message === 'invalid' ? form.dataset.invalid : form.dataset.unavailable;
    button.disabled = false;
  }
  status.focus();
});
`;
