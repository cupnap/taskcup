import {useCallback, useEffect, useRef, useState, type CSSProperties} from 'react';
import {Link, useOutletContext} from 'react-router-dom';
import {categoryInputSchema, categoryPatchSchema, categoryRetireSchema, type CategoryTransfer, type Project, type IssueCategory} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {EmptyState, Input, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {issueFormText, useDelayed, useLiveIssuePages} from '../issues/api';
import {More} from '../issues/common';
import {CategoryPill} from './issue-extensions';

type Editing = {action: 'create'} | {action: 'edit' | 'remove'; item: IssueCategory};
const progressPolling = {interval: 2000, until: (job: CategoryTransfer | undefined) => !!job && !['running', 'queued'].includes(job.state)};
const palette = ['#5769c7', '#2275a5', '#128073', '#54823d', '#b88728', '#aa6233', '#b24b59', '#9458a1'];

function CategoryColor({initial}: {initial?: string}) {
  const {t} = useText();
  const [color, setColor] = useState(initial ?? palette[0]!);
  return <div className="category-color">
    <Input label={t('categories.color')} name="color" value={color}
      maxLength={7} pattern="#[0-9a-fA-F]{6}" required onChange={event => setColor(event.currentTarget.value)} />
    <div className="category-palette" role="group" aria-label={t('categories.palette')}>
      {palette.map(value => <button type="button" key={value} aria-label={value} aria-pressed={value === color.toLowerCase()}
        style={{'--category-color': value} as CSSProperties} onClick={() => setColor(value)} />)}
    </div>
  </div>;
}

export function CategoriesPage() {
  const {t, number} = useText();
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const path = base + '/categories';
  const [version, setVersion] = useState(0);
  const [search, setSearch] = useState('');
  const [edit, setEdit] = useState<Editing>();
  const [receipt, setReceipt] = useState<CategoryTransfer>();
  const createButton = useRef<HTMLButtonElement>(null);
  const q = useDelayed(search.trim());
  const list = useLiveIssuePages<IssueCategory>(path + '?' + new URLSearchParams({q}), version);
  const canManage = project.actions.includes('categories.manage') && !project.archived;
  const canSeeProgress = (project.readActions ?? project.actions).includes('categories.manage');
  const active = useResource<{transfer: CategoryTransfer | null}>(canSeeProgress && !receipt ? path + '/transfers/current' : null);
  const transfer = receipt ?? active.data?.transfer;
  const refresh = useCallback(() => setVersion(n => n + 1), []);
  useProjectEvents(project.id, event => {
    if (event.type === 'categories.changed' || event.type === 'issue.created' ||
        event.type === 'issue.updated' || event.type === 'issue.deleted') {
      refresh();
      active.refresh();
    }
  }, refresh);
  function saved(job?: CategoryTransfer) {
    if (job) {
      setReceipt(job);
      window.requestAnimationFrame(() => createButton.current?.focus({preventScroll: true}));
    }
    setEdit(undefined);
    refresh();
  }

  return <section className="categories-page">
    <header className="categories-header">
      <div>
        <h2>{t('categories.title')}</h2>
        <p className="muted">{t('categories.intro')}</p>
      </div>
      {canManage && <button className="btn primary" ref={createButton} type="button" onClick={() => setEdit({action: 'create'})}>
        <Icon name="plus"/>{t('categories.create')}
      </button>}
    </header>
    {transfer && <CategoryProgress key={transfer.id} path={path} initial={transfer} editable={canManage} completed={refresh}
      dismiss={receipt ? () => {setReceipt(undefined); active.refresh();} : undefined} />}
    <Input label={t('categories.search')} type="search" maxLength={120} value={search} onChange={event => setSearch(event.currentTarget.value)}/>
    <Notice error={list.error ?? active.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && !list.error && !list.items.length && <EmptyState icon="layers" title={t(q ? 'categories.noMatches' : 'categories.empty')}
      hint={t(q ? 'categories.noMatchesHint' : canManage ? 'categories.emptyEdit' : 'categories.emptyRead')} />}
    {!!list.items.length && <div className="category-table">
      <div className="category-table-head" aria-hidden="true">
        <span>{t('categories.field')}</span><span>{t('categories.issueCount')}</span><span>{canManage && t('categories.actions')}</span>
      </div>
      <ul aria-label={t('categories.title')}>
        {list.items.map(item => <li key={item.id} className="category-row">
          <div><CategoryPill item={item}/>{item.retiring && <span className="muted category-state">{t('categories.retiring')}</span>}</div>
          <Link className="category-count" to={'/projects/' + project.id + '/issues?' + new URLSearchParams({categoryId: item.id})}
            aria-label={t('categories.issueCountLink', {name: item.name, count: number(item.issueCount)})}>{number(item.issueCount)}</Link>
          <div className="category-row-actions">
            {canManage && !item.retiring && <>
              <button className="btn icon-btn" type="button" aria-label={t('categories.edit', {name: item.name})}
                onClick={() => setEdit({action: 'edit', item})}><Icon name="settings" /></button>
              <button className="btn icon-btn" type="button" aria-label={t('categories.remove', {name: item.name})}
                onClick={() => setEdit({action: 'remove', item})}><Icon name="close" /></button>
            </>}
          </div>
        </li>)}
      </ul>
    </div>}
    {list.hasMore && <More more={list.more} busy={list.busy} />}
    {edit && <CategoryDialog path={path} edit={edit} close={() => setEdit(undefined)} saved={saved}/>}
  </section>;
}

function CategoryDialog({path, edit, close, saved}: {path: string; edit: Editing; close: () => void; saved: (job?: CategoryTransfer) => void}) {
  const {t} = useText();
  const task = useTask();
  const item = edit.action === 'create' ? undefined : edit.item;
  const deleting = edit.action === 'remove';
  const title = item ? t(deleting ? 'categories.remove' : 'categories.edit', {name: item.name}) : t('categories.create');
  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="category-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const form = new FormData(event.currentTarget);
      void task.run(async () => {
        if (deleting && item) {
          const transfer = await send<CategoryTransfer>(path + '/' + item.id + '/retire', 'POST', categoryRetireSchema, {version: item.version});
          saved(transfer);
          return;
        }
        const input = {name: issueFormText(form, 'name'), color: issueFormText(form, 'color')};
        if (item) await send(path + '/' + item.id, 'PATCH', categoryPatchSchema, {...input, version: item.version});
        else await send(path, 'POST', categoryInputSchema, input);
        saved();
      });
    }}>
      {deleting ? <p>{t('categories.removeHelp')}</p> : <>
        <Input label={t('categories.categoryName')} name="name" required maxLength={120} defaultValue={item?.name} data-initial-focus />
        <CategoryColor initial={item?.color}/>
      </>}
      <Notice error={task.error} />
      <div className="category-dialog-actions">
        <button type="button" className="btn" onClick={close} disabled={task.busy} data-initial-focus={deleting || undefined}>{t('issues.cancel')}</button>
        <button type="submit" className={'btn ' + (deleting ? 'danger' : 'primary')} disabled={task.busy}>
          {t(deleting ? 'categories.removeAction' : 'issues.save')}
        </button>
      </div>
    </form>
  </Dialog>;
}

function CategoryProgress({path, initial, editable, completed, dismiss}: {
  path: string; initial: CategoryTransfer; editable: boolean; completed: () => void; dismiss?: () => void;
}) {
  const {t, number} = useText();
  const task = useTask();
  const progress = useResource<CategoryTransfer>(path + '/transfers/' + initial.id, progressPolling);
  const current = progress.data ?? initial;
  const state = current.state;
  useEffect(() => {if (state === 'completed') completed();}, [state, completed]);
  return <div className="category-progress" role="status">
    <div>
      <strong>{t(state === 'completed' ? 'categories.cleared' : state === 'failed'
        ? 'categories.removalFailed' : 'categories.retiring')}</strong>
      {(state === 'queued' || state === 'running') && <p>{t('categories.remaining', {count: number(current.remaining)})}</p>}
    </div>
    <div className="category-row-actions">
      {state === 'failed' && editable && <button disabled={task.busy} type="button" className="btn" onClick={() =>
        void task.run(async () => {
          await command(path + '/transfers/' + initial.id + '/retry', 'POST');
          progress.refresh();
        })}>{t('categories.retry')}</button>}
      {state === 'completed' && dismiss && <button type="button" className="btn" onClick={dismiss}>{t('categories.dismiss')}</button>}
    </div>
    <Notice error={progress.error ?? task.error} />
  </div>;
}
