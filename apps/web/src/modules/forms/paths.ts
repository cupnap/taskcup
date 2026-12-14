import {idSchema,issueKeySchema} from '@taskcup/shared';
import {issuePath} from '../issues/api';

export const formsPath = (projectId: string) => '/projects/' + encodeURIComponent(projectId) + '/forms';
export const issueFormsPath = (key: string) => issuePath(issueKeySchema.parse(key)) + '/forms';
export const shareFormPath = (id: string) => '/forms/share/' + encodeURIComponent(idSchema.parse(id));

function escapeAttribute(value: string) {
  return value.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

export function collectorCode(id: string, title: string) {
  const path = new URL('/api/forms/collector/' + idSchema.parse(id),window.location.origin).href;
  return '<iframe src="' + escapeAttribute(path) + '" title="' + escapeAttribute(title) +
    '" referrerpolicy="origin" loading="lazy" width="320" height="640" style="display:block;width:100%;max-width:480px;border:0"></iframe>';
}

export function collectorScript(id: string, custom: boolean) {
  const formId=idSchema.parse(id);
  const src=new URL('/api/forms/collector/'+formId+'/embed.js',window.location.origin).href;
  const script='<script src="'+escapeAttribute(src)+'" referrerpolicy="origin"'+(custom?'':' defer')+'></script>';
  if (!custom) return script;
  return [
    script,
    '<script>',
    "  document.addEventListener('DOMContentLoaded', () => {",
    "    document.getElementById('taskcup-feedback')?.addEventListener('click', () => {",
    '      window.TaskcupIssueCollector?.["'+formId+'"]?.open({fieldValues: {}});',
    '    });',
    '  });',
    '</script>',
  ].join('\n');
}
