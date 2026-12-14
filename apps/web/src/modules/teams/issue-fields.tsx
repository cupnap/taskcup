import {Link} from 'react-router-dom';
import {teamOptionSchema, type Issue} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Detail, Editor, type IssueFieldExtension} from '../issues/Fields';
import {patchIssue} from '../issues/api';
import {IssueTeamPicker, readTeamSelection} from './IssueTeamPicker';
import {teamPath} from './paths';

function IssueTeamField({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const {t} = useText();
  const parsed = teamOptionSchema.nullable().safeParse(issue.extensions?.team);
  if (!parsed.success) return null;
  const team = parsed.data;
  const value = !team ? t('issues.none') : team.archived ? t('teams.archived')
    : <Link className="teams-field-link" to={teamPath(team.id)}>{team.name}</Link>;
  return <Detail message="teams.field">
    <Editor message="teams.field" value={value} editable={issue.actions.includes('issue.edit')} save={async data => {
      await patchIssue(issue.key, {extensions: {team: readTeamSelection(data)}});
      refresh();
    }}>
      <IssueTeamPicker initial={team} labelled={false} />
    </Editor>
  </Detail>;
}

export default [{id: 'team', Component: IssueTeamField}] satisfies IssueFieldExtension[];
