import {useRef, useState} from 'react';
import {mailQueueLimitsSchema, type MailQueueLimits} from '@taskcup/shared';
import {get, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';

const endpoint = '/admin/mail/queue/limits';
const fields = [
  {key:'workerBatch', label:'mail.workerBatch', hint:'mail.workerBatchHelp'},
  {key:'ownerInFlight', label:'mail.ownerInFlight', hint:'mail.ownerInFlightHelp'},
  {key:'subscriptionPending', label:'mail.subscriptionPending', hint:'mail.subscriptionPendingHelp'},
] as const;

function editable({workerBatch,ownerInFlight,subscriptionPending}: MailQueueLimits) {
  return {workerBatch:String(workerBatch),ownerInFlight:String(ownerInFlight),subscriptionPending:String(subscriptionPending)};
}

function LimitsForm({initial}: {initial: MailQueueLimits}) {
  const {t} = useText();
  const [saved,setSaved] = useState(initial);
  const [values,setValues] = useState(() => editable(initial));
  const firstField = useRef<HTMLInputElement>(null);
  const save = useTask();
  const reload = useTask();
  const busy = save.busy || reload.busy;
  const outdated = save.error === 'MAIL_QUEUE_LIMITS_CHANGED';
  const draft = mailQueueLimitsSchema.safeParse({
    version:saved.version,workerBatch:Number(values.workerBatch),
    ownerInFlight:Number(values.ownerInFlight),subscriptionPending:Number(values.subscriptionPending),
  });
  const changed = draft.success && fields.some(({key}) => draft.data[key] !== saved[key]);
  return <form className="mail-form" onSubmit={event => {
    event.preventDefault();
    if (!changed || busy || outdated) return;
    reload.clear();
    void save.run(async () => {
      const next = await send<MailQueueLimits>(endpoint,'PATCH',mailQueueLimitsSchema,draft.data);
      setSaved(next);
      setValues(editable(next));
    },'workspace.saved');
  }}>
    {fields.map(({key,label,hint}, index) => <Field key={key} label={t(label)} hint={hint}>
      <input ref={index===0 ? firstField : undefined}
        required type="number" min={1} max={mailQueueLimitsSchema.shape[key].maxValue ?? undefined} step={1}
        value={values[key]} readOnly={busy} onChange={event => {
          setValues({...values,[key]:event.target.value});
          if (!outdated) save.clear();
          reload.clear();
        }} />
    </Field>)}
    <Notice error={reload.error ?? save.error} success={reload.success ?? save.success} />
    <div className="button-row">
      <button className="btn primary" type="submit" aria-disabled={busy || !changed || outdated}>
        {t('mail.saveQueueLimits')}
      </button>
      {outdated && <button className="btn" type="button" disabled={reload.busy} onClick={() => {
        firstField.current?.focus();
        void reload.run(async () => {
          const next = await get<MailQueueLimits>(endpoint);
          setSaved(next);
          setValues(editable(next));
          save.clear();
        },'mail.queueLimitsReloaded');
      }}>{t('mail.reloadQueueLimits')}</button>}
    </div>
  </form>;
}

export function MailQueueLimitsPanel() {
  const {t} = useText();
  const resource = useResource<MailQueueLimits>(endpoint);
  return <section className="panel mail-panel mail-queue-limits" aria-labelledby="mail-queue-limits-title">
    <div className="mail-panel-heading"><h2 id="mail-queue-limits-title">{t('mail.queueLimits')}</h2></div>
    {resource.data ? <LimitsForm initial={resource.data} /> : resource.error ?
      <div className="mail-form">
        <Notice error={resource.error} />
        <div><button className="btn" type="button" onClick={resource.refresh}>{t('workspace.retry')}</button></div>
      </div> : <Loading />}
  </section>;
}
