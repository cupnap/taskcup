import {useSiteFeature} from '../admin-settings/presentation';
import { useKeyboardCommand } from '../keyboard/commands';
import { useRef, useState } from 'react';
import { createIssueLinkSchema, issueHierarchyLevel, type Issue, type IssueConfigDirection, type IssueLink, type IssueSearchResult } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueProperties } from '../issue-extras/Properties';
import {IssuePeerBinding} from '../peer-sync/IssuePeerBinding';
import { ChildProgress } from '../issue-extras/values';
import { IssueExternalLinks } from '../links/IssueExternalLinks';
import { issuePath } from './api';
import { IssuePicker, IssueReference, More } from './common';
import { openIssueCreator } from './create-request';
import {useDemoMode} from '../demo/Demo';

export function IssueChildren({issue, version}: {issue: Issue; version: number}) {
  const {t} = useText();
  const path = issuePath(issue.key);
  const subtasksEnabled = useSiteFeature('subtasks');
  const level = issueHierarchyLevel(issue.type);
  const items = usePages<IssueSearchResult>(
    level < 0 ? null : path + (level > 0 ? '/children' : '/subtasks'),
    version,
  );
  const canCreate = !issue.type.subtask && !issue.archived && !issue.archivedAt &&
    (level > 0 || subtasksEnabled) && issue.actions.includes('issue.create');
  const createLabel = t(level > 0 ? 'issues.createIssue' : 'issues.createSubtask');
  const createChild = () => openIssueCreator({projectId: issue.projectId, parent: issue});
  useKeyboardCommand(canCreate ? {id: 'create-child', label: createLabel, group: 'issue', run: createChild} : undefined);
  if (issue.type.subtask) return null;
  return (
    <section className="issue-section">
      <header className="issue-section-head">
        <h3>{t(level > 0 ? 'issues.children' : 'issues.subtasks')}</h3>
        {canCreate && (
          <button
            className="btn issue-small-button" type="button"
            onClick={createChild}
          >
            <Icon name="plus" />{createLabel}
          </button>
        )}
      </header>
      <ChildProgress issue={issue} />
      <RelatedList
        items={items.items}
        empty={items.loaded ? t(level > 0 ? 'issues.noChildren' : 'issues.noSubtasks') : ''}
      />
      {!items.loaded && !items.error && <Loading />}
      <Notice error={items.error} />
      {items.hasMore && <More busy={items.busy} more={items.more} />}
    </section>
  );
}

function RelatedList({items, empty}: {items: IssueSearchResult[]; empty: string}) {
  return items.length ? (
    <ul className="issue-related">
      {items.map((item) => <li key={item.id}><IssueReference issue={item} /></li>)}
    </ul>
  ) : empty && <p className="issue-muted">{empty}</p>;
}

export function IssueLinks({issue, version, refresh}: {issue: Issue; version: number; refresh: () => void}) {
  const {t, lookup} = useText();
  const [editing, setEditing] = useState(false);
  const [target, setTarget] = useState<IssueSearchResult | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const task = useTask();
  const path = issuePath(issue.key) + '/links';
  const result = usePages<IssueLink>(path, version);
  const editable = !useDemoMode() && issue.actions.includes('link.manage');
  const linksEnabled = useSiteFeature('links');
  const canAdd = editable && linksEnabled;
  const types = usePages<IssueConfigDirection>(editing && canAdd ? path + '/types' : null, version);
  const startEditing = () => setEditing(true);
  useKeyboardCommand(canAdd && !editing ? {
    id: 'link-issue', label: t('issues.addLink'), group: 'issue', run: startEditing,
  } : undefined);
  function cancel() {
    setTarget(null);
    setEditing(false);
    requestAnimationFrame(() => add.current?.focus());
  }
  return (
    <section className="issue-section">
      <header className="issue-section-head">
        <h3>{t('issues.links')}</h3>
        {canAdd && !editing && (
          <button ref={add} type="button" className="btn issue-small-button" onClick={startEditing}>
            <Icon name="link" />{t('issues.addLink')}
          </button>
        )}
      </header>
      {editing && canAdd && (
        <form className="issue-link-form" onSubmit={(event) => {
          event.preventDefault();
          if (!target) return;
          const type = new FormData(event.currentTarget).get('type');
          void task.run(async () => {
            await send<IssueLink>(path, 'POST', createIssueLinkSchema, {type, targetKey: target.key});
            refresh();
            cancel();
          });
        }} onKeyDown={(event) => {
          if (event.key === 'Escape') {event.stopPropagation(); cancel();}
        }}>
          {types.items.length > 0 && <Field label={t('issues.linkType')}>
            <select name="type" autoFocus defaultValue={types.items.some(type => type.key === 'blocks') ? 'blocks' : undefined}>
              {types.items.map(type => <option key={type.key} value={type.key}>
                {(type.legacyLabel && lookup('issues.link.' + type.key)) || type.label}
              </option>)}
            </select>
          </Field>}
          {types.hasMore && <More busy={types.busy} more={types.more} />}
          {!types.loaded && !types.error && <Loading />}
          {types.loaded && !types.items.length && <p className="issue-muted">{t('issues.noLinkTypes')}</p>}
          <Notice error={types.error} />
          <IssuePicker label={t('issues.targetIssue')} value={target} onChange={setTarget} excludedId={issue.id} />
          <div className="issue-actions">
            <button className="btn primary" type="submit" disabled={!target || !types.items.length || task.busy}>{t('issues.addLink')}</button>
            <button className="btn" type="button" onClick={cancel}>{t('issues.cancel')}</button>
          </div>
        </form>
      )}
      <Notice error={result.error ?? task.error} />
      {!result.loaded && !result.error && <Loading />}
      {result.loaded && !result.items.length && <p className="issue-muted">{t('issues.noLinks')}</p>}
      {result.items.length > 0 && (
        <ul className="issue-related">
          {result.items.map((link) => (
            <li key={link.id}>
              <div className="issue-related-row">
                <div>
                  <span className="issue-muted">{link.label ?? lookup('issues.link.' + link.type) ?? t('issues.unknown')}</span>
                  <IssueReference issue={link.issue} />
                </div>
                {editable && (
                  <button
                    className="icon-btn" type="button"
                    aria-label={t('issues.remove')}
                    onClick={() => void task.run(async () => {
                      await command(path + '/' + encodeURIComponent(link.id), 'DELETE');
                      refresh();
                    })}
                    disabled={task.busy}
                  ><Icon name="close" /></button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
    </section>
  );
}

export function IssueRelations({issue, version, refresh}: {issue: Issue; version: number; refresh: () => void}) {
  return <>
    <IssueLinks issue={issue} version={version} refresh={refresh} />
    <IssueExternalLinks key={issue.id} issue={issue} refresh={refresh} />
    <IssuePeerBinding issue={issue} version={version} />
    <IssueProperties issue={issue} version={version} />
  </>;
}
