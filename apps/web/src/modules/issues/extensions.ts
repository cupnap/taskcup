import type { Issue, IssueTransition, IssuePatch, IssueOptions, IssueSummary, Project, Screen } from '@taskcup/shared';
import type { ComponentType } from 'react';
import type { MessageKey } from '../../i18n';

export type IssueColumn = {
  id: string;
  label: MessageKey;
  defaultVisible?: boolean;
  Cell: ComponentType<{issue: IssueSummary; project: Project; refresh: (id: string) => void}>;
};

export type IssueCreateField = {
  id: string;
  Field: ComponentType<{project: Project; options: IssueOptions; typeId: string; required?: boolean}>;
  read: (form: FormData) => unknown;
};

export type IssueEditField = {
  id: string;
  visible?: (issue: Issue) => boolean;
  Field: ComponentType<{issue: Issue}>;
  read: (form: FormData, issue: Issue) => {value: unknown; patch?: unknown};
};

// Each feature can export its contributions from issue-extensions.tsx.
export type TransitionScreenProps = {
  issue: Issue;
  status: IssueTransition;
  screen: NonNullable<IssueTransition['screen']>;
  save: (fields: IssuePatch) => Promise<void>;
  close: () => void;
};
export type IssueDetailField = {
  id: string;
  order?: number;
  retainOnRefresh?: boolean;
  Field: ComponentType<{issue: Issue; refresh: () => void; editScreen?: Screen | null}>;
};
export type IssueWebExtensions = {
  columns?: IssueColumn[];
  createFields?: IssueCreateField[];
  editFields?: IssueEditField[];
  detailFields?: IssueDetailField[];
  transitionScreen?: ComponentType<TransitionScreenProps>;
};
const files = import.meta.glob<{default: IssueWebExtensions}>('../*/issue-extensions.tsx', {eager: true});
const extensions = Object.values(files).map(({default: extension}) => extension);
export const issueColumns = extensions.flatMap(({columns}) => columns ?? []);
export const issueCreateFields = extensions.flatMap(({createFields}) => createFields ?? []);
export const issueEditFields = extensions.flatMap(({editFields}) => editFields ?? []);
export const issueDetailFields = extensions.flatMap(({detailFields}) => detailFields ?? [])
  .sort((first, next) => (first.order ?? 50) - (next.order ?? 50));
export const TransitionScreen = extensions.find((e) => e.transitionScreen)?.transitionScreen;
