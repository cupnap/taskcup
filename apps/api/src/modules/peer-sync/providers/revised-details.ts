import type {SourceItem} from '../project-source';
import {asanaRevisedDetails} from './asana-details';
import {azureRevisedDetails} from './azure-devops-details';
import {clickUpRevisedDetails} from './clickup-details';
import {linearRevisedDetails} from './linear-details';
import {redmineRevisedDetails} from './redmine-details';
import {youtrackRevisedDetails} from './youtrack-details';

// Each provider names the kinds of details it reads more fully than 1.3.0 did. The others have nothing to read again.
export const revisedDetails:ReadonlyMap<string,readonly SourceItem['kind'][]>=new Map([
  ['asana',asanaRevisedDetails],['azure-devops',azureRevisedDetails],['clickup',clickUpRevisedDetails],['linear',linearRevisedDetails],
  ['redmine',redmineRevisedDetails],['youtrack',youtrackRevisedDetails]]);
