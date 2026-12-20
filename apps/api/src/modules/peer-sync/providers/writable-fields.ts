import type {sourceWritebackProviders} from '@taskcup/shared';
import type {WritableField} from '../project-source';
import {asanaWritableFields} from './asana-writeback';
import {azureWritableFields} from './azure-devops-writeback';
import {clickUpWritableFields} from './clickup-writeback';
import {githubWritableFields} from './github-writeback';
import {gitlabWritableFields} from './gitlab-writeback';
import {linearWritableFields} from './linear-writeback';
import {mondayWritableFields} from './monday-writeback';
import {redmineWritableFields} from './redmine-writeback';
import {trelloWritableFields} from './trello-writeback';
import {youtrackWritableFields} from './youtrack-writeback';

// The same fields as the capabilities of each source, for work that needs no connection to it.
const fields:Record<(typeof sourceWritebackProviders)[number],readonly WritableField[]>={asana:asanaWritableFields,'azure-devops':azureWritableFields,
  clickup:clickUpWritableFields,github:githubWritableFields,gitlab:gitlabWritableFields,linear:linearWritableFields,monday:mondayWritableFields,
  redmine:redmineWritableFields,trello:trelloWritableFields,youtrack:youtrackWritableFields};
export const writableFields:ReadonlyMap<string,readonly WritableField[]>=new Map(Object.entries(fields));
