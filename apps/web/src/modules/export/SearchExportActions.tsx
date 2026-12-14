import {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useNavigate} from 'react-router-dom';
import type {IssueExportJob} from '@taskcup/shared';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {BackgroundExport} from './BackgroundExport';
import {ExportActions, type ExportChoice, type ExportGroup} from './ExportActions';
import {exportsPage, jobsEndpoint} from './job-paths';

const formats: readonly {
  label: MessageKey;
  choices: readonly [label: MessageKey, format: ExportChoice['format'], fields?: 'current' | 'all'][];
}[] = [
  {label: 'export.spreadsheets', choices: [
    ['export.csvAll', 'csv', 'all'],
    ['export.excelCsvCurrent', 'excel-csv', 'current'],
    ['export.excelCsvAll', 'excel-csv', 'all'],
    ['export.excelCurrent', 'xlsx', 'current'],
    ['export.excelAll', 'xlsx', 'all'],
  ]},
  {label: 'export.documents', choices: [
    ['export.word', 'docx', 'all'],
    ['export.xml', 'xml', 'all'],
    ['export.json', 'json', 'all'],
    ['export.rss', 'rss'],
    ['export.rssComments', 'rss-comments'],
    ['export.html', 'html'],
    ['export.pdfList', 'pdf'],
    ['export.pdfDetails', 'pdf-details'],
  ]},
  {label: 'export.printing', choices: [
    ['export.printList', 'print-list'],
    ['export.printDetails', 'print-details'],
  ]},
];

export function SearchExportActions({query, describedBy, available}: {
  query: URLSearchParams; describedBy?: string; available: boolean;
}) {
  const {t} = useText();
  const {user} = useSession();
  const backgroundAllowed = user?.actions?.includes('export.jobs');
  const navigate = useNavigate();
  const [background, setBackground] = useState(false);
  const [limited, setLimited] = useState<ExportChoice>();
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const task = useTask();
  useLayoutEffect(() => {
    if (background || !available || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus({preventScroll: true});
  }, [available, background]);
  const prefix = '/api/query/export?';

  function choice(label: MessageKey, format: ExportChoice['format'], fields?: 'current' | 'all'): ExportChoice {
    const params = new URLSearchParams(query);
    params.set('format', format);
    if (fields) params.set('fields', fields);
    return {label, format, url: prefix + params};
  }
  const groups = formats.map(group => ({
    label: group.label,
    choices: group.choices.map(([label, format, fields]) => choice(label, format, fields)),
  }));
  const menu: ExportGroup[] = backgroundAllowed ? [...groups, {choices: [
    {label: 'export.background', action: () => { task.clear(); setBackground(true); }},
    {label: 'export.jobs', action: () => void navigate(exportsPage)},
  ]}] : groups;
  const jobGroups = [
    {label: groups[0]!.label, choices: [choice('export.csvCurrent', 'csv'), ...groups[0]!.choices]},
    ...groups.slice(1),
  ];

  function enqueue(selected: ExportChoice) {
    if (task.busy) return;
    void task.run(async () => {
      const search = new URL(selected.url, window.location.origin).searchParams;
      await command<IssueExportJob>(jobsEndpoint, 'POST', Object.fromEntries(search));
      void navigate(exportsPage);
    });
  }

  return <div className="search-export">
    <ExportActions labelKey="export.formats" groups={menu} describedBy={describedBy} triggerRef={trigger} available={available}
      quick={choice('query.export', 'csv')} onLimit={backgroundAllowed ? selected => {
        setLimited(selected);
        task.clear();
      } : undefined} />
    {available && limited && <div className="export-background-feedback">
      <p className="notice error" role="alert">{t('export.syncLimit')}</p>
      <button className="btn" type="button" disabled={task.busy} onClick={() => enqueue(limited)}>{t('export.enqueue')}</button>
      {!background && <Notice error={task.error} />}
    </div>}
    {background && backgroundAllowed && createPortal(<BackgroundExport groups={jobGroups} available={available} busy={task.busy} error={task.error}
      submit={enqueue} close={() => {
        if (task.busy) return;
        restoreFocus.current = true;
        setBackground(false);
      }} />, document.body)}
  </div>;
}
