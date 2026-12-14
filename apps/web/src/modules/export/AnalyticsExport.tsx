import {ExportActions} from './ExportActions';

export function AnalyticsExport({path, query, dashboard = false}: {path: string; query?: URLSearchParams; dashboard?: boolean}) {
  const url = (format: 'png' | 'pdf') => {
    const params = new URLSearchParams(query);
    params.set('format', format);
    return '/api' + path + '?' + params;
  };
  return <ExportActions key={path + (query?.toString() ?? '')} labelKey={dashboard ? 'report.exportDashboard' : 'report.exportReport'}
    groups={[{choices: [
      {label: 'report.exportPng', url: url('png'), format: 'png'},
      {label: 'report.exportPdf', url: url('pdf'), format: 'pdf'},
    ]}]} />;
}
