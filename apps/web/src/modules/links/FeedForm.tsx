import {useRef, useState, type FormEvent} from 'react';
import {
  defaultQueryColumns, linksFeedCreateSchema, linksFeedCreatedSchema, type LinksFeedCreated, type QueryColumn, type QuerySavedFilter,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {IssueDialog, More} from '../issues/common';
import {copyIssueText} from '../issue-ops/api';
import type {QueryMetadata} from '../query/QueryEditor';
import {ColumnOptions, useSearchColumns} from '../query/SearchResults';

export type SpreadsheetSeed = {q?: string; filterId?: string; columns?: QueryColumn[]};
export const feedPath = '/links/feeds';

export function FeedForm({projectId, seed, close, created}: {
  projectId?: string;
  seed?: SpreadsheetSeed;
  close: () => void;
  created: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [result, setResult] = useState<LinksFeedCreated>();
  const [mode, setMode] = useState(seed?.filterId ? 'filter' : 'tql');
  const [filterId, setFilterId] = useState(seed?.filterId ?? '');
  const [columns, setColumns] = useState<readonly QueryColumn[] | undefined>(seed?.columns);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const filters = usePages<QuerySavedFilter>(!projectId && mode === 'filter' ? '/query/filters' : null);
  const filter = filters.items.find(item => item.id === filterId);
  const current = useResource<QuerySavedFilter>(!projectId && mode === 'filter' && filterId && !filter ? '/query/filters/' + filterId : null);
  const options = current.data && !filter ? [current.data, ...filters.items] : filters.items;
  const displayColumns = columns ?? (mode === 'filter' ? (filter ?? current.data)?.columns : undefined) ?? defaultQueryColumns;
  const metadata = useResource<QueryMetadata>(columnsOpen ? '/query/suggestions' : null);
  const columnOptions = useSearchColumns(metadata.data, displayColumns);
  function dismiss() {if (!task.busy) close();}
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = data.get('name');
    const input = projectId ? {
      kind: 'calendar', name, projectId, pastDays: Number(data.get('pastDays')), futureDays: Number(data.get('futureDays')),
    } : {
      kind: 'spreadsheet', name, columns, ...(mode === 'filter' ? {filterId} : {q: data.get('q')}),
    };
    void task.run(async () => {
      const reply = await send<LinksFeedCreated>(feedPath, 'POST', linksFeedCreateSchema, input);
      setResult(linksFeedCreatedSchema.parse(reply));
      created();
    });
  }
  return <IssueDialog title={t(result ? 'links.feedCreated' : 'links.addFeed')} close={dismiss}>
    {result ? <FeedSecret result={result} close={close} /> : <form className="links-editor" onSubmit={submit}>
      <Input name="name" label={t('links.feedName')} maxLength={120} required data-initial-focus />
      {projectId ? <div className="links-form-grid">
        <Input name="pastDays" type="number" min={0} max={3650} defaultValue={90} required label={t('links.pastDays')} />
        <Input name="futureDays" type="number" min={0} max={3650} defaultValue={365} required label={t('links.futureDays')} />
      </div> : <>
        <Field label={t('links.feedSource')}>
          <select value={mode} onChange={event => setMode(event.target.value)}>
            <option value="tql">{t('links.tql')}</option>
            <option value="filter">{t('links.savedFilter')}</option>
          </select>
        </Field>
        {mode === 'filter' ? <>
          <Field label={t('links.savedFilter')}>
            <select required value={filterId} onChange={event => setFilterId(event.target.value)}>
              <option value="">{t('links.chooseFilter')}</option>
              {options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </Field>
          {!filters.loaded && !filters.error && <Loading />}
          <Notice error={filters.error ?? current.error} />
          {filters.hasMore && <More busy={filters.busy} more={filters.more} />}
        </> : <Field label={t('links.tql')} hint="links.qHint">
          <textarea dir="ltr" name="q" rows={3} maxLength={8192} defaultValue={seed?.q ?? ''} />
        </Field>}
        <div className="links-configure-columns">
          <button type="button" className="btn" aria-expanded={columnsOpen} onClick={() => setColumnsOpen(open => !open)}>
            <Icon name="grid" />{t('links.configureColumns')}
          </button>
        </div>
        {columnsOpen && <ColumnOptions options={columnOptions} selected={displayColumns} change={setColumns} error={metadata.error} />}
      </>}
      <Notice error={task.error} />
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={dismiss}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy || !projectId && mode === 'filter' && !filterId}>{t('links.addFeed')}</button>
      </div>
    </form>}
  </IssueDialog>;
}

function SecretField({label, value, focus = false}: {label: string; value: string; focus?: boolean}) {
  const {t} = useText();
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  async function copy() {
    try {
      await copyIssueText(value);
      setCopied(true);
      setFailed(false);
    } catch {
      input.current?.select();
      setFailed(true);
    }
  }
  return <div className="links-secret-field">
    <Field label={label}>
      <input ref={input} autoFocus={focus} type="text" value={value} readOnly autoComplete="off" spellCheck={false}
        onFocus={event => event.currentTarget.select()} />
    </Field>
    <button className="btn" type="button" aria-label={t('links.copyField', {label})} onClick={() => void copy()}>
      <Icon name="copy" />{t(copied ? 'identity.copied' : 'identity.copy')}
    </button>
    {failed && <p className="notice error" role="alert">{t('links.copyFailed')}</p>}
  </div>;
}

function FeedSecret({result, close}: {result: LinksFeedCreated; close: () => void}) {
  const {t} = useText();
  const url = new URL(result.path, window.location.origin).href;
  const spreadsheet = result.feed.kind === 'spreadsheet';
  return <div className="links-editor">
    <p>{t('links.feedUrlHint')}</p>
    <SecretField label={t('links.feedUrl')} value={url} focus />
    <p className="muted">{t(spreadsheet ? 'links.excelSetup' : 'links.calendarSetup')}</p>
    {spreadsheet && <>
      <SecretField label={t('links.sheetFormula')} value={'=IMPORTDATA("' + url + '")'} />
      <p className="muted">{t('links.sheetSetup')}</p>
    </>}
    <div className="issue-actions issue-actions-end">
      <button type="button" className="btn primary" onClick={close}>{t('links.done')}</button>
    </div>
  </div>;
}
