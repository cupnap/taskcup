import {localizationText, type Actor} from '@taskcup/shared';
import {registerIssueExtension} from '../issues';
import {constantText, localeSql} from '../../core/issue-constant-text';

registerIssueExtension({
  key: 'resolution',
  history: {
    labelKey: 'workflow.resolution',
    async format(values, {client, actor}) {
      const keys = values.filter((value): value is string => typeof value === 'string');
      if (!keys.length) return values.map(() => null);
      const {rows} = await client.query<{id: string; name: string; legacy_key: string | null}>(
        `SELECT id,${constantText('r', localeSql(actor.language))} AS name,legacy_key FROM issue_resolutions r
         WHERE id::text=ANY($1::text[]) OR legacy_key=ANY($1::text[])`,
        [keys],
      );
      const names = new Map<string, string>();
      for (const {id, name, legacy_key: legacyKey} of rows) {
        names.set(id, name);
        if (legacyKey) names.set(legacyKey, name);
      }
      return values.map(value => typeof value === 'string' ? names.get(value) ?? value : null);
    },
  },
  async present(issues, _actor, client) {
    const {rows} = await client.query<{id: string; resolution: string}>(
      'SELECT id,workflow_resolution AS resolution FROM issues WHERE id=ANY($1::uuid[]) AND workflow_resolution IS NOT NULL',
      [issues.map((i) => i.id)],
    );
    return new Map(rows.map((r) => [r.id, r.resolution]));
  },
});
function approvalHistory(values: readonly unknown[], {actor}: {actor: Actor}) {
  const language = actor.language ?? 'en';
  return values.map(value => {
    if (typeof value !== 'string') return null;
    const state = value === 'approve' ? 'approved' : value === 'decline' ? 'declined' : value;
    return localizationText(language, 'approval.state.' + state) ?? null;
  });
}

registerIssueExtension({key: 'approvalStatus', history: {labelKey: 'workflow.approvalStatus', format: approvalHistory}});
registerIssueExtension({key: 'approvalPeople', history: {labelKey: 'workflow.approvalPeople'}});
registerIssueExtension({key: 'approvalDecision', history: {labelKey: 'workflow.approvalDecision', format: approvalHistory}});
