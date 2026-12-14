import type {OfflineDraft} from '../../pwa/storage';
import type {IssueCreation, IssueSearchResult, IssueType, NewIssue} from '@taskcup/shared';

export type CreateRequest = {
  projectId?: string;
  parent?: IssueSearchResult & {type: Pick<IssueType, 'hierarchyLevel' | 'subtask' | 'epic'>};
  linked?: IssueSearchResult;
  offlineDraft?: OfflineDraft;
  title?: string;
  description?: string;
  type?: IssueType;
  submit?: (fields: NewIssue) => Promise<IssueCreation>;
  created?: (issue: IssueCreation) => void;
};
export const createIssueEvent = 'taskcup:issue-create';

export function openIssueCreator(request: CreateRequest) {
  window.dispatchEvent(new CustomEvent<CreateRequest>(createIssueEvent, {detail: request}));
}
