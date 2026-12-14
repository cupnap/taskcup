import { useState, type FormEvent } from 'react';
import { mailHandlerSchema, type MailHandlerOptions, type MailHandlerView } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';

export function HandlerForm({path, options, handler, onSaved, onCancel}: {
  path: string;
  options: MailHandlerOptions;
  handler?: MailHandlerView;
  onSaved: (saved: MailHandlerView) => void;
  onCancel: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [createIssue, setCreateIssue] = useState(handler?.createIssue ?? true);
  const [commentOnReply, setCommentOnReply] = useState(handler?.commentOnReply ?? true);
  const [issueType, setIssueType] = useState(handler?.issueTypeId ?? options.types[0]?.id ?? '');
  const [component, setComponent] = useState(handler?.componentId ?? '');
  const [senderPolicy, setSenderPolicy] = useState(handler?.unknownSender ?? 'reject');
  const unknownSender = createIssue ? senderPolicy : 'reject';
  const [requireAuthentication, setRequireAuthentication] = useState(handler?.requireAuthentication ?? false);
  const components = options.components.filter(option => !option.typeIds.length || option.typeIds.includes(issueType));

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    void task.run(async () => {
      const saved = await send<MailHandlerView>(handler ? path + '/' + handler.id : path,
        handler ? 'PUT' : 'POST', mailHandlerSchema, {
          host: values.get('host'), port: Number(values.get('port')), address: values.get('address'),
          username: values.get('username'), password: values.get('password') || undefined,
          folder: values.get('folder'), successFolder: values.get('successFolder') || null, errorFolder: values.get('errorFolder'),
          intervalSeconds: Number(values.get('intervalSeconds')), enabled: values.has('enabled'), createIssue, commentOnReply,
          issueTypeId: createIssue ? issueType : null, componentId: createIssue && component ? component : null,
          unknownSender, serviceAccountId: unknownSender === 'serviceAccount' ? values.get('serviceAccountId') : null,
          requireAuthentication, authservId: requireAuthentication ? values.get('authservId') : null,
          senderLimitPerHour: Number(values.get('senderLimitPerHour')),
        });
      onSaved(saved);
    });
  }

  return <section className="panel mail-panel" aria-labelledby="handler-settings-title">
    <div className="mail-panel-heading"><div>
      <h3 id="handler-settings-title">{t(handler ? 'mail.editHandler' : 'mail.newHandler')}</h3>
      {handler && <p>{handler.address}</p>}
    </div></div>
    <form className="mail-form" onSubmit={save}>
      <fieldset disabled={task.busy} className="mail-form">
        <fieldset className="mail-form mail-handler-group">
          <legend>{t('mail.imap')}</legend>
          <div className="mail-host-fields">
            <Input name="host" dir="ltr" label={t('mail.host')} defaultValue={handler?.host} autoCapitalize="none" spellCheck={false}
              placeholder={t('mail.imapExample')} maxLength={253} required />
            <Input name="port" label={t('mail.port')} type="number" min={1} max={65535} defaultValue={handler?.port ?? 993} required />
          </div>
          <div className="mail-paired-fields">
            <Input name="username" dir="ltr" label={t('mail.username')} defaultValue={handler?.username} maxLength={254}
              autoComplete="off" required />
            <Input name="password" label={t('mail.password')} type="password" autoComplete="new-password" maxLength={4096}
              hint={handler?.passwordConfigured ? 'mail.passwordStored' : undefined} required={!handler?.passwordConfigured} />
          </div>
          <div className="mail-paired-fields">
            <Input name="address" label={t('mail.mailboxAddress')} type="email" defaultValue={handler?.address}
              maxLength={254} required />
            <Input name="folder" dir="ltr" label={t('mail.mailFolder')} defaultValue={handler?.folder ?? 'INBOX'} maxLength={250} required />
          </div>
          <div className="mail-paired-fields">
            <Input name="successFolder" dir="ltr" label={t('mail.successFolder')} hint="mail.successFolderHint"
              defaultValue={handler?.successFolder ?? ''} maxLength={250} />
            <Input name="errorFolder" dir="ltr" label={t('mail.errorFolder')} defaultValue={handler?.errorFolder ?? 'Taskcup Errors'}
              maxLength={250} required />
          </div>
        </fieldset>
        <fieldset className="mail-form mail-handler-group">
          <legend>{t('mail.actions')}</legend>
          <label className="mail-check"><input type="checkbox" checked={createIssue}
            onChange={event => setCreateIssue(event.target.checked)} />{t('mail.createIssue')}</label>
          <label className="mail-check"><input type="checkbox" checked={commentOnReply}
            onChange={event => setCommentOnReply(event.target.checked)} />{t('mail.commentOnReply')}</label>
          {createIssue && <div className="mail-paired-fields">
            <Field label={t('mail.defaultType')}>
              <select value={issueType} onChange={event => { setIssueType(event.target.value); setComponent(''); }} required>
                <option value="">{t('mail.chooseType')}</option>
                {options.types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
              </select>
            </Field>
            <Field label={t('mail.component')} hint="mail.componentHint">
              <select value={component} onChange={event => setComponent(event.target.value)}>
                <option value="">{t('mail.noComponent')}</option>
                {components.map(option => <option key={option.id} value={option.id}>
                  {option.fieldName ? t('mail.componentOption', {field: option.fieldName, name: option.name}) : option.name}
                </option>)}
              </select>
            </Field>
          </div>}
          <label className="mail-check"><input type="checkbox" name="enabled" defaultChecked={handler?.enabled ?? true} />
            {t('mail.enabled')}</label>
        </fieldset>
        {!requireAuthentication && <p className="mail-warning">{t('mail.unverifiedWarning')}</p>}
        <details className="mail-details">
          <summary>{t('mail.mailPolicy')}</summary>
          <div className="mail-form mail-details-content">
            <div className="mail-paired-fields">
              <Field label={t('mail.unknownSender')}>
                <select value={unknownSender} onChange={event => {
                  setSenderPolicy(event.target.value === 'serviceAccount' ? 'serviceAccount' : 'reject');
                }}>
                  <option value="reject">{t('mail.reject')}</option>
                  <option value="serviceAccount" disabled={!createIssue}>{t('mail.serviceAccount')}</option>
                </select>
              </Field>
              {unknownSender === 'serviceAccount' && <Field label={t('mail.account')}>
                <select name="serviceAccountId" defaultValue={handler?.serviceAccountId ?? ''} required>
                  <option value="">{t('mail.chooseAccount')}</option>
                  {options.serviceAccounts.map(account => <option key={account.id} value={account.id}>{account.name}</option>)}
                </select>
              </Field>}
            </div>
            <label className="mail-check"><input type="checkbox" checked={requireAuthentication}
              onChange={event => setRequireAuthentication(event.target.checked)} />{t('mail.strictAuth')}</label>
            {requireAuthentication && <Input name="authservId" dir="ltr" label={t('mail.authserv')} hint="mail.authservHint"
              defaultValue={handler?.authservId ?? ''} maxLength={253} required autoCapitalize="none" spellCheck={false} />}
            <div className="mail-paired-fields">
              <Input name="intervalSeconds" label={t('mail.interval')} type="number" min={15} max={3600}
                defaultValue={handler?.intervalSeconds ?? 60} required />
              <Input name="senderLimitPerHour" label={t('mail.senderLimit')} type="number" min={1} max={600}
                defaultValue={handler?.senderLimitPerHour ?? 30} required />
            </div>
          </div>
        </details>
      </fieldset>
      <Notice {...task} />
      <div className="button-row">
        <button type="submit" className="btn primary" disabled={task.busy || (!createIssue && !commentOnReply)}>{t('workspace.save')}</button>
        <button type="button" className="btn" onClick={onCancel}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </section>;
}
