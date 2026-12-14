import {useMemo, useRef, useState, type MouseEvent, type ReactNode} from 'react';
import type {ExternalLink, Issue, Page} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {EmptyState, Loading, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {More} from '../issues/common';
import {useSiteFeature} from '../admin-settings/presentation';
import {ExternalPreview} from './ExternalPreview';
import {LinkEditor, addLabel, type LinkChange, type LinkEditorMode} from './LinkEditor';

export function LinkCollection({path, mode, projectId, issueId, canManage, refreshIssue, heading, issue}: {
  path: string;
  mode: LinkEditorMode;
  projectId: string;
  issueId?: string;
  issue?: Issue;
  canManage: boolean;
  refreshIssue?: () => void;
  heading?: (add: ReactNode) => ReactNode;
}) {
  const {t} = useText();
  const enabled = useSiteFeature('links');
  const [revision, setRevision] = useState(0);
  const [change, setChange] = useState<LinkChange>();
  const add = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const query = mode === 'pages' ? '' : '?kind=' + (mode === 'designs' ? 'design' : 'related');
  const polling = useMemo(() => previewPolling(revision), [revision]);
  const data = usePages<ExternalLink>(path + query, revision, {polling});
  const canEditLinks = canManage || !!issue;
  const canAdd = canEditLinks && enabled;

  function refresh() {setRevision(value => value + 1);}
  useProjectEvents(projectId, event => {
    if ((event.type === 'links.changed' || event.type === 'issue-extras.remote-link.changed') && event.payload.issueId === issueId) refresh();
  }, refresh);

  function edit(event: MouseEvent<HTMLButtonElement>, next: LinkChange) {
    opener.current = event.currentTarget;
    setChange(next);
  }
  function close(refreshed = false) {
    setChange(undefined);
    requestAnimationFrame(() => {
      const focus = !refreshed && opener.current?.isConnected ? opener.current : add.current;
      focus?.focus();
    });
  }

  const addButton = canAdd && <button type="button" ref={add} className={mode === 'pages' ? 'btn primary' : 'btn issue-small-button'}
    onClick={event => edit(event, {kind: 'add'})}><Icon name="plus" />{t(addLabel[mode])}</button>;
  const hint = mode === 'related' ? (canAdd ? 'links.noLinks' : 'links.noLinksRead') : (canAdd ? 'links.noDesigns' : 'links.noDesignsRead');
  return <>
    {heading ? heading(addButton) : addButton && <div className="links-tab-actions">{addButton}</div>}
    {!data.loaded && !data.error && <Loading />}
    <Notice error={data.error} />
    {data.loaded && !data.items.length && (mode === 'pages' ? <EmptyState icon="book" title={t('links.noPages')}
      hint={t(canAdd ? 'links.noPagesManage' : 'links.noPagesRead')} /> : <p className="muted links-empty" role="status">{t(hint)}</p>)}
    {data.items.length > 0 && <ul className="links-collection">
      {data.items.map(link => <li key={link.id} className="links-collection-item" data-display={link.display}>
        <ExternalPreview {...link} />
        {canEditLinks && <div className="links-item-actions">
          {enabled && <button className="text-btn" type="button" aria-label={t('links.editNamed', {title: link.title})}
            onClick={event => edit(event, {kind: 'edit', link})}>{t('issues.edit')}</button>}
          <button className="icon-btn" type="button" aria-label={t('links.removeNamed', {title: link.title})}
            onClick={event => edit(event, {kind: 'remove', link})}><Icon name="close" /></button>
        </div>}
      </li>)}
    </ul>}
    {data.hasMore && <More busy={data.busy} more={data.more} />}
    {change && (change.kind === 'remove' ? canEditLinks : canAdd) && <LinkEditor path={path} mode={mode} change={change} close={close} issue={issue} canManage={canManage}
      reload={() => {refresh(); refreshIssue?.();}} />}
  </>;
}

function previewPolling(revision: number) {
  // A mutation may finish before its metadata. Stop polling after a few
  // first-page reads, on pagination, or once every visible card is ready.
  let reads = 0;
  return {
    interval: 2_000,
    until: (page: Page<ExternalLink> | undefined) => ++reads >= (revision ? 5 : 3) || !page ||
      !page.items.some(link => (link.display === 'card' || link.display === 'embed') && !link.preview),
  };
}
