import { useParams } from 'react-router-dom';
import { issueKeySchema, type Issue } from '@taskcup/shared';
import { Loading, Notice } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import { issuePage, issuePath } from '../issues/api';
import { PluginPage } from './PluginSlots';

export function IssuePluginPage() {
  const {issueKey}=useParams();
  const key=issueKeySchema.safeParse(issueKey);
  const {data,error}=useResource<Issue>(key.success?issuePath(key.data):null);
  if (!key.success || data?.archivedAt) return <Notice error="NOT_FOUND"/>;
  if (error) return <Notice error={error}/>;
  if (!data) return <Loading/>;
  return <PluginPage fallback={issuePage(data.key)}
    context={{slot:'issue.fullscreen',projectId:data.projectId,issueId:data.id,issueKey:data.key}}/>;
}
