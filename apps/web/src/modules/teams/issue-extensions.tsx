import {useSession} from '../../session';
import type {IssueWebExtensions} from '../issues/extensions';
import {IssueTeamPicker, readTeamSelection} from './IssueTeamPicker';

function CreateTeamField() {
  const {user} = useSession();
  return user?.actions?.includes('teams.view') ? <IssueTeamPicker /> : null;
}

export default {
  createFields: [{
    id: 'team',
    Field: CreateTeamField,
    read: form => readTeamSelection(form) ?? undefined,
  }],
} satisfies IssueWebExtensions;
