import {localeDirection, matchLocale, documentToText,type OfflineLease} from '@taskcup/shared';
import packs from 'virtual:taskcup-offline-messages';
import {browserLanguage} from '../i18n/browser-language';
import {issuePage} from '../modules/issues/api';
import {RequestError} from '../client';
import type messages from '../modules/pwa/messages';
import {canInstallApp,installApp,installedApp,installEvent,registerAppWorker} from './browser';
import {
  allowOffline,clearOffline,creationCatalogKey,draftQueuedEvent,forgetOfflineDraft,readCreationCatalog,readOffline,rejectOfflineAccount,saveOfflineDraft,
  offlineGeneration,offlineGenerationKey,offlineKey,sessionEndedKey,settleQueuedIssue,type OfflineDraft,type QueuedIssue,
} from './storage';
import {createQueueSync,interrupted,refreshOfflineLease} from './sync';
import {prepareCreationCatalog} from './creation-catalog';
import type {createOfflineComposer} from './offline-create';
import {formatCalendarInput} from '../ui/calendar-value';
import '../ui/styles/theme.css';
import './offline.css';

const root = document.querySelector('main')!;
const brand = document.querySelector<HTMLAnchorElement>('.offline-brand')!;
const secure = window.isSecureContext && 'serviceWorker' in navigator;
const preferredLanguage = browserLanguage();
type Phase = 'checking'|'online'|'offline'|'signedOut'|'error';
let phase:Phase = 'checking';
let lease:OfflineLease | undefined;
let revision = 0;
let expiryTimer:number | undefined;
let notice:'draftSaved'|'draftError'|'loadError'|'creationDownloadFailed'|undefined;
let editing:OfflineDraft | undefined;
let preparing = false;
let composer:ReturnType<typeof createOfflineComposer>|undefined;
let composing:{userId:string;generation:string|null;projects:readonly string[]}|undefined;
const composerHost = document.createElement('div');
document.body.append(composerHost);
let activeIssue = new URLSearchParams(location.search).get('issue') ??
  /^\/browse\/([A-Z0-9_]+-\d+)$/i.exec(location.pathname)?.[1];
let activeIssueId:string|undefined;
const queue = createQueueSync(()=>refresh());

function element<K extends keyof HTMLElementTagNameMap>(tag:K,content?:string,style?:string) {
  const node = document.createElement(tag);
  if (content) node.textContent = content;
  if (style) node.className = style;
  return node;
}

function button(title:string,run:()=>void,style='button') {
  const node = element('button',title,style);
  node.type = 'button';
  node.addEventListener('click',run);
  return node;
}

function link(title:string,url:string,style='button') {
  const node = element('a',title,style);
  node.href = url;
  return node;
}

const saved = () => phase==='online' || phase==='offline' ? readOffline() : undefined;
let language = preferredLanguage;
function text(key:keyof typeof messages) {
  return packs[language]?.['pwa.' + key] ?? packs.en['pwa.' + key]!;
}

function refresh(focus?:string) {
  const focusId = focus ?? document.activeElement?.id;
  const expanded = new Set([...root.querySelectorAll('details.queued-fields[open]')].map(node=>node.id));
  const data = saved();
  if (composing && (!data || composing.userId!==data.userId || composing.generation!==data.generation ||
    composing.projects.some(id=>!data.creationProjectIds?.includes(id)))) {
    composing = undefined;
    composer?.close();
  }
  language = matchLocale(lease?.language ?? data?.language) ?? preferredLanguage;
  document.documentElement.lang = language;
  document.documentElement.dir = localeDirection(language);
  document.documentElement.dataset.theme = lease?.theme ?? data?.theme ?? 'system';
  document.title = text('title') + ' · Taskcup';
  brand.setAttribute('aria-label',text('return'));
  window.clearTimeout(expiryTimer);
  if (data) expiryTimer = window.setTimeout(refresh, Math.max(1, data.expiresAt-Date.now()));

  const intro = element('header',undefined,'offline-intro');
  const title = element('h1',text('title'));
  title.id = 'offline-title';
  title.tabIndex = -1;
  const connection = element('span',text(phase==='offline' ? 'network' : phase==='checking' ? 'checking' :
    phase==='error' ? 'loadError' : 'online'),'connection');
  connection.setAttribute('role','status');
  connection.dataset.phase = phase;
  intro.append(title,connection);

  const controls = element('section',undefined,'offline-panel');
  controls.append(element('h2',text('manage')));
  if (data || (phase==='online' && lease?.expiresAt)) controls.append(element('p',text('consent')));
  const actions = element('div',undefined,'offline-actions');
  if (data) {
    actions.append(button(text('clear'),() => {
      queue.stop();
      clearOffline();
      editing = undefined;
      activeIssue = undefined;
      activeIssueId = undefined;
      notice = undefined;
      refresh('offline-title');
    }));
  } else if (phase==='online' && lease?.expiresAt && secure) {
    actions.append(button(text('enable'),() => { void enable(); },'button primary'));
  } else if (phase==='online' || phase==='signedOut' || phase==='offline') {
    controls.append(element('p',text(!secure ? 'secure' : phase==='online' ? 'blocked' : 'disabled')));
  }
  if (phase==='error') actions.append(button(text('check'),() => void check()));
  if (installedApp()) controls.append(element('p',text('installed')));
  else if (canInstallApp()) actions.append(button(text('install'),() => void installApp().catch(() => undefined)));
  else if (secure) controls.append(element('p',text('installPhone')));
  if (phase!=='offline') actions.append(link(text('return'),'/projects'));
  controls.append(actions);

  const status = element('p',notice ? text(notice) : '',notice && notice!=='draftSaved' ? 'draft-error' : 'draft-notice');
  status.setAttribute('role','status');
  root.replaceChildren(intro,controls,status);
  if (data) {
    root.append(renderIssues(data.issues),renderQueue(data,expanded),renderDrafts(data));
  }
  if (focusId) document.getElementById(focusId)?.focus();
}

function renderIssues(issues:NonNullable<ReturnType<typeof saved>>['issues']) {
  const panel = element('section',undefined,'offline-panel');
  panel.append(element('h2',text('recent')));
  const selected = issues.find(item=>activeIssueId ? item.id===activeIssueId : item.key===activeIssue);
  if (selected) {
    activeIssueId = selected.id;
    const article = element('article',undefined,'offline-preview');
    const heading = element('h3',selected.title);
    heading.id = 'issue-preview';
    heading.tabIndex = -1;
    article.append(heading,element('p',selected.key + ' · ' + selected.status,'offline-meta'));
    if (selected.description) article.append(element('p',selected.description,'offline-description'));
    const actions = element('div',undefined,'offline-actions');
    actions.append(button(text('close'),() => {
      activeIssue = undefined;
      activeIssueId = undefined;
      refresh('recent-'+selected.id);
    }));
    if (phase==='online') actions.append(link(text('current'),issuePage(selected.key)));
    article.append(actions);
    panel.append(article);
  }
  if (!issues.length) panel.append(element('p',text('noRecent')));
  const list = element('ul',undefined,'offline-list');
  for (const issue of issues) {
    const row = element('li');
    const target = link(issue.key+' '+issue.title,'/offline.html?'+new URLSearchParams({issue:issue.key}),'issue-link');
    target.id = 'recent-'+issue.id;
    target.addEventListener('click',event=>{
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      event.preventDefault();
      activeIssueId = issue.id;
      refresh('issue-preview');
    });
    row.append(target,element('span',issue.status,'offline-meta'));
    list.append(row);
  }
  if (issues.length) panel.append(list);
  return panel;
}

function renderQueue(data:NonNullable<ReturnType<typeof saved>>,expanded:Set<string>) {
  const panel = element('section',undefined,'offline-panel');
  const heading = element('h2',text('queue'));
  heading.id = 'offline-queue';
  heading.tabIndex = -1;
  panel.append(heading);
  if (!data.queued.length) {
    panel.append(element('p',text('queueEmpty')));
    return panel;
  }
  const list = element('ul',undefined,'offline-list');
  for (const draft of data.queued) {
    const row = element('li');
    const actions = element('div',undefined,'offline-actions');
    const paused = draft.retry?.at===null;
    if (phase==='online') actions.append(button(text(draft.failed || paused ? 'queueRetry' : 'queueSend'),() => {
      const current = revision;
      void settleQueuedIssue(data.userId,draft.id,'retry').then(async () => {
        if (current!==revision) return;
        refresh('offline-queue');
        await queue.start(data.userId,()=>current===revision);
      }).catch(() => undefined);
    }));
    if (draft.failed || paused || phase!=='online') actions.append(button(text('remove'),() => {
      void settleQueuedIssue(data.userId,draft.id,'remove').then(() => refresh('offline-queue'));
    }));
    const details = element('div',undefined,'offline-queued-issue');
    details.append(element('strong',draft.issue.title),
      element('p',text(draft.failed ? 'queueFailed' : paused ? 'queuePaused' : phase==='online' && draft.retry ? 'queueWaiting' : 'queued'),'offline-meta'));
    if (draft.preview) {
      details.append(element('p',[draft.preview.project,draft.preview.type].filter(Boolean).join(' · '),'offline-meta'));
      const fields = queuedFields(draft,data.language);
      if (fields) {
        fields.open = expanded.has(fields.id);
        details.append(fields);
      }
    }
    row.append(details,actions);
    list.append(row);
  }
  panel.append(list);
  return panel;
}

function queuedFields(draft:QueuedIssue,language:OfflineLease['language']) {
  const {description,labels,dueDate} = draft.issue;
  const fields:[name:string,value:string|undefined][] = [
    [text('description'), typeof description==='string' ? description : description && documentToText(description)],
    [text('queueLabels'),labels?.join(', ')],
    [text('queuePriority'),draft.preview?.priority],
    [text('queueStatus'),draft.preview?.status],
    [text('queueDueDate'),dueDate ? formatCalendarInput(dueDate,'date',language) : undefined],
  ];
  const details = element('details',undefined,'queued-fields');
  details.id = 'queued-fields-'+draft.id;
  const list = element('dl');
  for (const [label,value] of fields) if (value) {
    list.append(element('dt',label),element('dd',value,'offline-description'));
  }
  if (!list.childElementCount) return;
  const summary = element('summary',text('queueFields'));
  summary.id = details.id+'-summary';
  details.append(summary,list);
  return details;
}

function renderDrafts(data:NonNullable<ReturnType<typeof saved>>) {
  const panel = element('section',undefined,'offline-panel');
  panel.append(element('h2',text('drafts')));
  const catalog = readCreationCatalog();
  const list = element('ul',undefined,'offline-list');
  for (const draft of data.drafts) {
    const row = element('li');
    const actions = element('div',undefined,'offline-actions');
    if (phase==='online') actions.append(link(text('review'),'/projects?'+new URLSearchParams({offlineDraft:draft.id})));
    actions.append(button(text('edit'),() => {
      editing = {...draft};
      refresh('draft-title');
    }),button(text('remove'),() => {
      void forgetOfflineDraft(data.userId,draft.id).then(() => {
        if (editing?.id===draft.id) editing = undefined;
        refresh('new-draft');
      });
    }));
    row.append(element('strong',draft.title),actions);
    list.append(row);
  }
  if (data.drafts.length) panel.append(list);
  const create = button(text('newDraft'),() => void openComposer(), 'button primary');
  create.id = 'new-draft';
  create.disabled = preparing || !catalog?.projects.length;
  if (!editing) panel.append(create);
  else panel.append(draftForm(data.userId,editing));
  if (preparing) {
    const loading = element('p',text('creationDownloading'));
    loading.setAttribute('role','status');
    panel.append(loading);
  } else if (!catalog?.projects.length) {
    panel.append(element('p',text('creationOfflineEmpty')));
  }
  if (phase==='online' && !preparing) {
    const actions = element('div',undefined,'offline-actions');
    const select = element('select');
    select.id = 'offline-prepare-project';
    const label = element('label',text('creationProject'));
    label.htmlFor = select.id;
    const available = catalog?.availableProjects ?? [];
    for (const project of available.filter(project=>data.creationProjectIds?.includes(project.id))) {
      const option = element('option',project.name);
      option.value = project.id;
      select.append(option);
    }
    if (select.options.length) actions.append(label,select);
    actions.append(button(text('creationDownload'),() => void prepare(select.value || undefined)));
    panel.append(actions);
  }
  return panel;
}

async function openComposer() {
  const data = saved();
  const catalog = readCreationCatalog();
  if (!data || !catalog?.projects.length) return;
  const projectId = data.issues.find(issue=>issue.id===activeIssueId || issue.key===activeIssue)?.projectId ??
    /^\/projects\/([\da-f-]{36})(?:\/|$)/i.exec(location.pathname)?.[1];
  const launch = {userId:data.userId,generation:data.generation,projects:catalog.projects.map(({project})=>project.id)};
  composing = launch;
  try {
    const {createOfflineComposer} = await import('./offline-create');
    const current = saved();
    if (launch!==composing || current?.userId!==launch.userId || current.generation!==launch.generation ||
      launch.projects.some(id=>!current.creationProjectIds?.includes(id))) return;
    composer ??= createOfflineComposer(composerHost);
    composer.open(data,catalog,projectId && launch.projects.includes(projectId) ? projectId : undefined,() => {
      composing = undefined;
      composer?.close();
      refresh('new-draft');
    });
  } catch {
    composing = undefined;
    notice = 'creationDownloadFailed';
    refresh();
  }
}

function draftForm(userId:string,draft:OfflineDraft) {
  const form = element('form',undefined,'offline-draft-form');
  const titleLabel = element('label',text('draftTitle'));
  titleLabel.htmlFor = 'draft-title';
  const title = element('input');
  title.name = 'title';
  title.id = 'draft-title';
  title.maxLength = 255;
  title.required = true;
  title.value = draft.title;
  title.addEventListener('input',() => {
    draft.title = title.value;
    title.setCustomValidity('');
  });
  const descriptionLabel = element('label',text('description'));
  descriptionLabel.htmlFor = 'draft-description';
  const description = element('textarea');
  description.name = 'description';
  description.id = 'draft-description';
  description.rows = 4;
  description.maxLength = 6000;
  description.value = draft.description;
  description.addEventListener('input',() => { draft.description = description.value; });
  const actions = element('div',undefined,'offline-actions');
  const submit = element('button',text('saveDraft'),'button primary');
  actions.append(submit,button(text('cancel'),() => {
    editing = undefined;
    refresh('new-draft');
  }));
  form.append(titleLabel,title,descriptionLabel,description,actions);
  form.addEventListener('submit',event=>{
    event.preventDefault();
    if (!draft.title.trim()) {
      title.setCustomValidity(text('draftTitle'));
      title.reportValidity();
      return;
    }
    submit.disabled = true;
    void saveOfflineDraft(userId,{...draft,title:draft.title.trim()}).then(success => {
      notice = success ? 'draftSaved' : 'draftError';
      if (success) editing = undefined;
      refresh(success ? 'new-draft' : 'draft-title');
    });
  });
  return form;
}

async function check(failures = 0, creation = false) {
  const attempt = ++revision;
  queue.stop();
  const data = readOffline();
  const ids = data?.issues.map(issue=>issue.id) ?? [];
  if (!navigator.onLine) {
    phase = 'offline';
    refresh();
    return;
  }
  try {
    const current = await refreshOfflineLease(ids,confirmed => {
      if (attempt!==revision) return false;
      if (data && data.userId!==confirmed.userId) {
        editing = undefined;
        activeIssue = undefined;
        activeIssueId = undefined;
      }
      rejectOfflineAccount(confirmed.userId);
      return true;
    },undefined,creation || !!data?.creationProjectIds);
    if (attempt!==revision) return;
    lease = current;
    phase = 'online';
    void queue.start(current.userId,()=>attempt===revision).catch(() => undefined);
  } catch (error) {
    if (attempt!==revision) return;
    if (error instanceof RequestError && (error.status===401 || error.status===403)) {
      clearOffline();
      editing = undefined;
      activeIssue = undefined;
      activeIssueId = undefined;
      lease = undefined;
      phase = 'signedOut';
    } else {
      phase = error instanceof RequestError && error.status ? 'error' : 'offline';
      if (navigator.onLine && data && interrupted(error)) queue.retryLease(failures,()=>void check(failures+1,creation));
    }
  }
  refresh();
}

async function enable() {
  const generation = offlineGeneration();
  preparing = true;
  notice = undefined;
  try {
    await check(0,true);
    const current = lease;
    const attempt = revision;
    if (phase==='online' && current?.expiresAt) {
      if (!await allowOffline(current,generation,() => revision===attempt)) notice = 'loadError';
      else {
        refresh();
        await prepareCreationCatalog(current.userId);
      }
    }
  } catch { notice = 'creationDownloadFailed'; }
  finally {
    preparing = false;
    refresh('offline-title');
  }
}

async function prepare(projectId?:string) {
  preparing = true;
  notice = undefined;
  refresh();
  try {
    await check(0,true);
    if (phase==='online' && lease) await prepareCreationCatalog(lease.userId,projectId);
  } catch { notice = 'creationDownloadFailed'; }
  finally {
    preparing = false;
    refresh('new-draft');
  }
}

window.addEventListener('storage',event=>{
  if (event.key===offlineGenerationKey) {
    revision++;
    queue.stop();
    editing = undefined;
    activeIssue = undefined;
    activeIssueId = undefined;
    refresh();
    return;
  }
  if (event.key===sessionEndedKey) {
    revision++;
    queue.stop();
    editing = undefined;
    activeIssue = undefined;
    activeIssueId = undefined;
    lease = undefined;
    phase = 'signedOut';
    refresh();
    return;
  }
  if (event.key!==offlineKey && event.key!==creationCatalogKey && event.key!==null) return;
  if (!saved() || event.newValue===null) editing = undefined;
  refresh();
});
window.addEventListener('online',() => void check());
window.addEventListener('offline',() => void check());
window.addEventListener(draftQueuedEvent,() => {
  if (phase!=='online' || !lease) return;
  const attempt = revision;
  void queue.start(lease.userId,()=>attempt===revision).catch(() => undefined);
});
window.addEventListener(installEvent,() => refresh());
void registerAppWorker();
refresh();
void check();
