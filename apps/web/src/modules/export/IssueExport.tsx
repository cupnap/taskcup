import type {Issue, QueryExportPolicy} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {useResource} from '../../ui/hooks';
import {ExportActions, type ExportChoice} from './ExportActions';

function choices(key: string): ExportChoice[] {
  const route = '/api/export/issues/' + encodeURIComponent(key) + '?format=';
  return [
    {format: 'print-details', url: route + 'print-details', label: 'export.printIssue'},
    {format: 'pdf', url: route + 'pdf', label: 'export.pdfIssue'},
    {format: 'xml', url: route + 'xml', label: 'export.xml'},
    {format: 'docx', url: route + 'docx', label: 'export.word'},
  ];
}

export function IssueExport({issue}: {issue: Pick<Issue, 'key' | 'projectId' | 'archived' | 'archivedAt'>}) {
  const {t} = useText();
  const projectKey = issue.key.slice(0, issue.key.lastIndexOf('-'));
  const policy = useResource<QueryExportPolicy>(issue.archived || issue.archivedAt
    ? null : '/query/export-policy?' + new URLSearchParams({q: 'project = ' + projectKey}));
  useProjectEvents(issue.projectId, event => {
    if (event.type === 'policies.classification.changed') policy.refresh();
  }, policy.refresh);
  if (policy.data?.scope === 'blocked') return <span className="export-policy-note">{t('export.blocked')}</span>;
  return <ExportActions compact labelKey="export.issue" groups={[{choices: choices(issue.key)}]} />;
}
