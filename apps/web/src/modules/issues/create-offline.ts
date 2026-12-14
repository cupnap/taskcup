import {useEffect, useState} from 'react';
import {createIssueSchema, type IssueCreation, type IssueOptions, type Project} from '@taskcup/shared';
import {command, RequestError} from '../../client';
import {forgetOfflineDraft, queueOfflineIssue, readOffline} from '../../pwa/storage';

type CreationFields = {priorityId?: string; statusId?: string};

export function useOfflineQueue(offlineUser: string | undefined) {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const update = () => setEnabled(offlineUser!==undefined && !navigator.onLine && readOffline()?.userId===offlineUser);
    window.addEventListener('online',update);
    window.addEventListener('offline',update);
    window.addEventListener('storage',update);
    update();
    return () => {
      window.removeEventListener('online',update);
      window.removeEventListener('offline',update);
      window.removeEventListener('storage',update);
    };
  }, [offlineUser]);
  return enabled;
}

export async function queueOfflineCreation(userId: string, id: string, project: Project, type: string,
  options: IssueOptions, fields: CreationFields, cachedOnly: boolean,
) {
  const checked = createIssueSchema.safeParse(fields);
  if (!checked.success) throw new RequestError('INVALID_INPUT',400);
  if (!await queueOfflineIssue(userId,{id,projectId:project.id,issue:checked.data,preview:{
    project:project.name,type,
    priority:options.priorities.find(priority=>priority.id===fields.priorityId)?.name,
    status:options.statuses.find(status=>status.id===fields.statusId)?.name,
  }},cachedOnly))
    throw new RequestError('OFFLINE_QUEUE_FULL',409);
}

export async function submitOfflineDraft(projectId: string, userId: string, draftId: string, fields: CreationFields) {
  let issue: IssueCreation;
  try {
    issue = await command<IssueCreation>('/pwa/projects/'+encodeURIComponent(projectId)+'/drafts','POST',{
      id:draftId,userId,issue:fields,
    });
  } catch (error) {
    if (error instanceof RequestError && error.code==='OFFLINE_DRAFT_SUBMITTED')
      await forgetOfflineDraft(userId,draftId);
    throw error;
  }
  await forgetOfflineDraft(userId,draftId);
  return issue;
}
