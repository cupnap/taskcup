import {registerIssueExtension} from '../issues';

registerIssueExtension({
  key: 'customFieldGroups',
  async present(issues, _actor, client) {
    const {rows} = await client.query<{issueId: string; id: string; name: string}>(
      `SELECT DISTINCT i.id AS "issueId",g.id,g.name
       FROM issues i JOIN customfield_values v ON v.issue_id=i.id
       JOIN customfield_definitions d ON d.id=v.field_id AND d.kind IN ('group','groups')
       CROSS JOIN LATERAL unnest(CASE WHEN d.kind='group' THEN ARRAY[v.text_value] ELSE v.list_value END) picked(id)
       JOIN permission_groups g ON g.id::text=picked.id
       WHERE i.id=ANY($1::uuid[]) AND customfield_visible(d,i.project_id,i.type_id)`,
      [issues.map(({id}) => id)],
    );
    const byIssue = new Map<string, Record<string, string>>();
    for (const {issueId, id, name} of rows) {
      const groups = byIssue.get(issueId) ?? {};
      groups[id] = name;
      byIssue.set(issueId, groups);
    }
    return byIssue;
  },
});
