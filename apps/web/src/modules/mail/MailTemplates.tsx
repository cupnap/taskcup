import {useState} from 'react';
import {useOutletContext, useSearchParams} from 'react-router-dom';
import {
  mailTemplateKindSchema, mailTemplateLanguageSchema, mailTemplatePreviewInputSchema, mailTemplateSaveSchema,
  notificationKinds, notificationRuleKindSchema, type MailTemplate, type MailTemplatePreview, type MailTemplateView,
  type NotificationCustomEvent, type Project,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge, Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {LocaleSelect} from '../../ui/LocaleSelect';
import {MailNavigation} from './MailQueue';

export function MailTemplates() {
  const {t} = useText();
  const {user} = useSession();
  return <>
    <Title title={t('mail.title')} />
    {user?.actions?.includes('mail.admin') ? <>
      <MailNavigation active="templates" />
      <TemplateSettings base="/admin/mail/templates" />
    </> : <Notice error="FORBIDDEN" />}
  </>;
}

export function ProjectMailTemplates() {
  const {project,base} = useOutletContext<{project:Project; base:string}>();
  return project.actions.includes('mail.manage') ? <TemplateSettings base={base + '/mail/templates'} project /> : <Notice error="FORBIDDEN" />;
}

type EventOption = Pick<NotificationCustomEvent,'id'|'name'|'archived'>;

function TemplateSettings({base,project = false}: {base:string; project?:boolean}) {
  const {t,locale:interfaceLocale} = useText();
  const [params,setParams] = useSearchParams();
  const kind = mailTemplateKindSchema.catch('notification').parse(params.get('kind'));
  const locale = mailTemplateLanguageSchema.catch(interfaceLocale).parse(params.get('language'));
  const selected = notificationRuleKindSchema.safeParse(params.get('event'));
  const rule = kind === 'notification' && selected.success ? selected.data : '';
  const path = base + '/' + kind + '/' + locale;
  const query = rule ? '?' + new URLSearchParams({event:rule}) : '';
  const resource = useResource<MailTemplateView>(path + query);
  const events = usePages<EventOption>(kind === 'notification' ? base + '/events' : null);
  const selectedCustomMissing = rule.startsWith('custom:') && !events.items.some(item => 'custom:' + item.id === rule);
  return <section className="panel mail-panel mail-template-panel" aria-labelledby="mail-templates-title">
    <div className="mail-panel-heading">
      <div><h2 id="mail-templates-title">{t('mail.templates')}</h2>
        <p>{t(project ? 'mail.projectTemplatesHelp' : 'mail.templatesHelp')}</p></div>
    </div>
    <div className="mail-paired-fields">
      <Field label={t('mail.templateKind')}>
        <select value={kind} onChange={event => setParams({kind:event.target.value,language:locale})}>
          <option value="notification">{t('mail.queueKind.notification')}</option>
          <option value="digest">{t('mail.queueKind.digest')}</option>
        </select>
      </Field>
      <Field label={t('mail.templateLanguage')}>
        <LocaleSelect value={locale} onChange={language => setParams({kind,language,...(rule && {event:rule})})} />
      </Field>
    </div>
    {kind === 'notification' && <div className="mail-template-event">
      <Field label={t('mail.templateEvent')}>
        <select value={rule} onChange={event => setParams({kind,language:locale,...(event.target.value && {event:event.target.value})})}>
          <option value="">{t('mail.templateAllEvents')}</option>
          <optgroup label={t('mail.templateStandardEvents')}>
            {notificationKinds.map(kind => <option key={kind} value={kind}>{t(`notifications.event.${kind}`)}</option>)}
          </optgroup>
          {(selectedCustomMissing || events.items.length > 0) && <optgroup label={t('notifications.customEvents')}>
            {selectedCustomMissing && <option value={rule}>{t('mail.templateSelectedEvent')}</option>}
            {events.items.map(item => <option key={item.id} value={'custom:' + item.id}>
              {item.archived ? t('mail.templateArchivedEvent',{name:item.name}) : item.name}
            </option>)}
          </optgroup>}
        </select>
      </Field>
      {events.hasMore && <button className="btn" type="button" onClick={events.more} disabled={events.busy}>{t('mail.templateMoreEvents')}</button>}
      <Notice error={events.error} />
    </div>}
    {resource.error ? <><Notice error={resource.error} />
      <div><button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button></div></> :
      resource.data ? <TemplateEditor key={path + query + '/' + resource.data.version} path={path} query={query} initial={resource.data}
        sync={resource.refresh} digest={kind === 'digest'} inherited={project || !!rule} /> : <Loading />}
  </section>;
}

function TemplateEditor({path, query, initial, sync, digest, inherited}: {
  path:string; query:string; initial:MailTemplateView; sync:()=>void; digest:boolean; inherited:boolean;
}) {
  const {t} = useText();
  const [stored, setStored] = useState(initial);
  const [draft, setDraft] = useState(stored.template);
  const [preview, setPreview] = useState<MailTemplatePreview>();
  const [previewFormat, setPreviewFormat] = useState<'html'|'text'>('html');
  const saveTask = useTask();
  const previewTask = useTask();
  const pending = saveTask.busy || previewTask.busy;
  const dirty = draft.subject !== stored.template.subject || draft.text !== stored.template.text || draft.html !== stored.template.html;
  function change(key: keyof MailTemplate, value: string) {
    setDraft(current => ({...current,[key]:value}));
    setPreview(undefined);
    previewTask.clear();
    saveTask.clear();
  }
  async function save(template: MailTemplate | null) {
    const next = await send<MailTemplateView>(path + query,'PUT',mailTemplateSaveSchema,{version:stored.version,template});
    setStored(next);
    setDraft(next.template);
    if (!template) setPreview(undefined);
  }
  return <div className="mail-template-layout">
    <form className="mail-form" onSubmit={event => {
      event.preventDefault();
      void saveTask.run(() => save(draft), 'workspace.saved');
    }}>
      <div><Badge variant={stored.configured ? 'live' : 'neutral'}
        text={t(stored.configured ? 'mail.customTemplate' : inherited ? 'mail.inheritedTemplate' : 'mail.standardTemplate')} /></div>
      <p className="mail-panel-note">{t(digest ? 'mail.digestVariablesHelp' : 'mail.templateVariablesHelp', {
        content:'{{content}}', subject:'{{subject}}', key:'{{issueKey}}', title:'{{issueTitle}}',
      })}</p>
      <Input label={t('mail.templateSubject')} value={draft.subject} maxLength={300} required disabled={pending}
        onChange={event => change('subject',event.target.value)} />
      <Field label={t('mail.templateText')}>
        <textarea value={draft.text} onChange={event => change('text',event.target.value)} rows={4} maxLength={4000} required disabled={pending} />
      </Field>
      <Field label={t('mail.templateHtml')}>
        <textarea dir="ltr" value={draft.html} onChange={event => change('html',event.target.value)} rows={4} maxLength={4000} required disabled={pending} />
      </Field>
      <p className="mail-panel-note">{t('mail.templateHtmlHelp')}</p>
      <div className="button-row">
        <button type="submit" className="btn primary" disabled={pending || !dirty}>{t('workspace.save')}</button>
        <button type="button" className="btn" disabled={pending} onClick={() => {
          void previewTask.run(async () => setPreview(await send<MailTemplatePreview>(path + '/preview' + query,'POST',
            mailTemplatePreviewInputSchema,{template:draft})));
        }}>{t('mail.templatePreview')}</button>
        <button type="button" className="btn" disabled={pending || (!stored.configured && !dirty)} onClick={() => {
          void saveTask.run(() => save(null), 'workspace.saved');
        }}>{t(inherited ? 'mail.removeTemplateOverride' : 'mail.resetTemplate')}</button>
      </div>
      {(saveTask.error || saveTask.success) && <Notice error={saveTask.error} success={saveTask.success} />}
      {saveTask.error === 'CONFLICT' && <div><button type="button" className="btn" onClick={sync}>{t('mail.reloadTemplate')}</button></div>}
    </form>
    <section className="mail-template-preview" aria-label={t('mail.previewHeading')}>
      <div className="mail-panel-heading">
        <h3>{t('mail.previewHeading')}</h3>
        {preview && <select aria-label={t('mail.previewFormat')} value={previewFormat}
          onChange={event => setPreviewFormat(event.target.value === 'text' ? 'text' : 'html')}>
          <option value="html">{t('mail.formatHtml')}</option>
          <option value="text">{t('mail.formatText')}</option>
        </select>}
      </div>
      {previewTask.error && <Notice error={previewTask.error} />}
      {previewTask.busy ? <Loading /> : preview ? <>
        <p className="mail-template-subject">{preview.subject}</p>
        {previewFormat === 'html' ? <iframe title={t('mail.previewHeading')} sandbox=""
          srcDoc={preview.html.replace('<head>', "<head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">")} /> :
          <pre>{preview.text}</pre>}
      </> : <p className="mail-panel-note">{t('mail.previewHelp')}</p>}
    </section>
  </div>;
}
