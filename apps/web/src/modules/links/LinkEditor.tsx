import {type FormEvent} from 'react';
import {
  externalLinkCreateSchema, externalLinkUpdateSchema, externalLinkUrlSchema, isFigmaDesign, issueRemoteLinkInputSchema, type ExternalLink, type Issue, type IssueRemoteLink,
} from '@taskcup/shared';
import {command, get, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {issuePath} from '../issues/api';
import {usePeerLinkFields} from './PeerLinkFields';
import {IssueDialog} from '../issues/common';

export type LinkEditorMode = 'pages' | 'related' | 'designs';
export type LinkChange = {kind: 'add'} | {kind: 'edit' | 'remove'; link: ExternalLink};

export const addLabel = {
  pages: 'links.addPage', related: 'links.addLink', designs: 'links.addDesign',
} as const satisfies Record<LinkEditorMode, MessageKey>;
const displays = {
  url: 'links.displayUrl', inline: 'links.displayInline', card: 'links.displayCard', embed: 'links.displayEmbed',
} as const satisfies Record<ExternalLink['display'], MessageKey>;

export function LinkEditor({path, mode, change, close, reload, issue, canManage}: {
  path: string;
  issue?: Issue;
  canManage: boolean;
  mode: LinkEditorMode;
  change: LinkChange;
  close: (refresh?: boolean) => void;
  reload: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const peer = usePeerLinkFields(change.kind === 'add' ? issue : undefined);
  const link = change.kind === 'add' ? undefined : change.link;
  const itemPath = link ? path + '/' + encodeURIComponent(link.id) : path;
  const legacy = !canManage && issue ? issuePath(issue.key) + '/remote-links' : undefined;
  const legacyItem = legacy && link ? legacy + '/' + encodeURIComponent(link.id) : undefined;
  const versionQuery = link ? '?version=' + link.version : '';
  const title = t(change.kind === 'add' ? addLabel[mode] : change.kind === 'edit' ? 'links.edit' : 'links.remove');
  const stale = task.error === 'CONFLICT';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = {
      url: form.get('url'), title: form.get('title'), display: form.get('display') ?? undefined,
      summary: mode === 'related' ? form.get('summary') || null : undefined,
      kind: mode === 'pages' ? 'page' : mode === 'designs' ? 'design' : form.get('kind') ?? undefined,
    };
    void task.run(async () => {
      if (!await peer.submit(form)) {
        if (legacyItem) {
          const {id: _id, peer: _peer, object, ...existing} = await get<IssueRemoteLink>(legacyItem);
          await send(legacyItem + versionQuery, 'PUT', issueRemoteLinkInputSchema,
            {...existing, object: {...object, url: body.url, title: body.title, summary: body.summary}});
        } else if (legacy) {
          await send(legacy, 'POST', issueRemoteLinkInputSchema,
            {object: {url: body.url, title: body.title, summary: body.summary}});
        } else if (link) await send(itemPath, 'PUT', externalLinkUpdateSchema, {...body, version: link.version});
        else await send(path, 'POST', externalLinkCreateSchema, body);
      }
      reload();
      close(true);
    });
  }
  function dismiss() {
    if (!task.busy) {
      if (stale) reload();
      close(stale);
    }
  }
  const notice = stale ? <p className="notice error" role="alert">{t('links.staleLink')}</p> : <Notice error={task.error} />;
  const cancel = <button type="button" className="btn" disabled={task.busy} onClick={dismiss}>{t('issues.cancel')}</button>;
  return (
    <IssueDialog title={title} close={dismiss}>
      {change.kind === 'remove' ? <div className="links-editor">
        <p>{t('links.removePrompt', {title: change.link.title})}</p>
        {notice}
        <div className="issue-actions issue-actions-end">
          <button type="button" className="btn" data-initial-focus disabled={task.busy} onClick={dismiss}>{t('issues.cancel')}</button>
          <button type="button" className="btn issue-delete-button" disabled={task.busy || stale} onClick={() => void task.run(async () => {
            await command((legacyItem ?? itemPath) + versionQuery, 'DELETE');
            reload();
            close(true);
          })}>{t('issues.delete')}</button>
        </div>
      </div> : <form className="links-editor" onSubmit={submit}>
        {peer.fields}
        {peer.showAddress && <>
        <Input name="url" type="url" autoComplete="off" maxLength={2048} required data-initial-focus
          label={t('links.url')} defaultValue={link?.url}
          hint={mode === 'designs' ? 'links.invalidDesign' : undefined}
          onInput={event => event.currentTarget.setCustomValidity('')}
          onBlur={event => {
            const input = event.currentTarget;
            const value = input.value.trim();
            const valid = mode === 'designs' ? isFigmaDesign(value) : externalLinkUrlSchema.safeParse(value).success;
            input.setCustomValidity(!value || valid ? '' : t(mode === 'designs' ? 'links.invalidDesign' : 'links.invalidLink'));
          }} />
        <Input name="title" maxLength={255} required label={t('links.title')} defaultValue={link?.title} />
        {mode === 'related' && <Field label={t('links.summary')}>
          <textarea name="summary" rows={3} maxLength={2000} defaultValue={link?.summary ?? undefined} />
        </Field>}
        {canManage && mode === 'related' && <Field label={t('links.kind')}>
          <select name="kind" defaultValue={link?.kind ?? 'link'}>
            <option value="link">{t('links.kindLink')}</option>
            <option value="page">{t('links.kindPage')}</option>
          </select>
        </Field>}
        {canManage && <Field label={t('links.display')}>
          <select name="display" defaultValue={link?.display ?? (mode === 'designs' ? 'embed' : 'card')}>
            {(Object.keys(displays) as ExternalLink['display'][]).map(display =>
              <option key={display} value={display}>{t(displays[display])}</option>)}
          </select>
        </Field>}
        </>}
        {notice}
        <div className="issue-actions issue-actions-end">{cancel}<button type="submit" className="btn primary"
          disabled={task.busy || stale}>{t('issues.save')}</button></div>
      </form>}
    </IssueDialog>
  );
}
