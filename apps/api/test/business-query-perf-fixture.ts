import type {WorkflowScheme} from '@taskcup/shared';
import type {Pool} from 'pg';

const categories = ['Закупки', 'Склад', 'Логистика', 'Маркетинг', 'Юристы', 'Финансы',
  'Найм', 'Офис', 'ИТ', 'Безопасность', 'Обучение', 'Продажи'];
const first = (count: number, prefix: string) => Array.from({length: count}, (_, index) => prefix + ' ' + (index+1));
export const businessQueryValues = {
  category: categories.slice(0, 5),
  goals: first(18, 'Цель'),
  approver: first(20, 'Согласующий'),
};
export const businessQueryTables = ['project_issue_categories', 'issue_categories', 'project_goals', 'goal_issue_links',
  'workflow_approval_rounds', 'workflow_approval_people', 'workflow_approval_search'] as const;

export async function seedBusinessQueryFields(pool: Pool, project: {id: string; ownerId: string}) {
  await pool.query(`WITH inserted AS (
      INSERT INTO project_issue_categories(project_id,name,color) SELECT $1,name,'#336699'
      FROM unnest($2::text[]) AS c(name) RETURNING id,name
    ), catalogue AS (
      SELECT id,array_position($2::text[],name) AS position FROM inserted
    )
    INSERT INTO issue_categories(project_id,issue_id,category_id,issue_number)
    SELECT i.project_id,i.id,c.id,i.number FROM issues i JOIN catalogue c ON c.position=
      1+floor(12*power((hashtext(i.number::text)::bigint+2147483648)/4294967296.0,2))::int
    WHERE i.project_id=$1 AND i.number%4<>0`, [project.id, categories]);
  await pool.query(`WITH inserted AS (
      INSERT INTO project_goals(project_id,name,owner_id)
      SELECT $1,'Цель '||n,$2 FROM generate_series(1,40) n RETURNING id,name
    ), catalogue AS (
      SELECT id,split_part(name,' ',2)::int AS position FROM inserted
    )
    INSERT INTO goal_issue_links(issue_id,goal_id)
    SELECT i.id,c.id FROM issues i JOIN catalogue c ON c.position=ANY((ARRAY[
      1+(i.number*13)%40,1+(i.number*17+3)%40,1+(i.number*29+7)%40
    ])[:(i.number%8)/2])
    WHERE i.project_id=$1 ON CONFLICT DO NOTHING`, [project.id, project.ownerId]);
  const {rows: people} = await pool.query<{id: string; email: string}>(`
    INSERT INTO users(name,email)
    SELECT 'Согласующий '||n,'approval-'||n||'@example.test' FROM generate_series(1,60) n RETURNING id,email`);
  const ids = people.sort((a, b) => a.email.localeCompare(b.email, 'en', {numeric: true})).map(person => person.id);
  await pool.query(`INSERT INTO project_members(project_id,user_id,role)
    SELECT $1,id,'viewer' FROM unnest($2::uuid[]) AS people(id)`, [project.id, ids]);
  const {rows: [scheme]} = await pool.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id]);
  const approved = scheme!.live.statuses.find(status => status.category === 'done')!;
  const declined = scheme!.live.statuses.find(status => status.category === 'todo')!;
  await pool.query(`INSERT INTO workflow_approval_rounds(project_id,issue_id,workflow_id,status_id,approved_status_id,
      declined_status_id,name,state,requested_at,completed_at,latest)
    SELECT i.project_id,i.id,$2,i.status_id,$3,$4,'Согласование закупки',
      (ARRAY['approved','declined','cancelled','pending'])[1+(i.number/4)%4],
      now()-interval '1 minute'*i.number,
      CASE WHEN (i.number/4)%4<>3 THEN now()-interval '1 minute'*i.number+interval '1 hour' END,true
    FROM issues i WHERE i.project_id=$1 AND i.number%4<>0`,
  [project.id, scheme!.live.workflows[0]!.id, approved.id, declined.id]);
  await pool.query(`INSERT INTO workflow_approval_people(round_id,user_id,decision,decided_at)
    SELECT r.id,($2::uuid[])[1+((hashtext(i.number::text)::bigint+2147483648+k*13)%60)],
      CASE r.state WHEN 'approved' THEN 'approve' WHEN 'declined' THEN 'decline' END,
      CASE WHEN r.state IN ('approved','declined') THEN r.completed_at END
    FROM workflow_approval_rounds r JOIN issues i ON i.id=r.issue_id CROSS JOIN generate_series(1,5) k
    WHERE r.project_id=$1 AND k<=1+(hashtext('roster:'||i.number)::bigint+2147483648)%5`, [project.id, ids]);
  await pool.query(`INSERT INTO workflow_approval_search(project_id,issue_id,round_id,state,approver_ids)
    SELECT r.project_id,r.issue_id,r.id,r.state,array_agg(a.user_id ORDER BY a.user_id)
    FROM workflow_approval_rounds r JOIN workflow_approval_people a ON a.round_id=r.id
    WHERE r.project_id=$1 GROUP BY r.id`, [project.id]);
}

export type BusinessCounts = {broad: number; negative: number; empty: number};
type SelectionCounts = BusinessCounts & {selected: number; alternate: number; named: number};
export async function businessQueryCounts(pool: Pool, projectId: string) {
  const [category, goals, approvalStatus, approver] = await Promise.all([
    pool.query<SelectionCounts>(`SELECT count(*) FILTER(WHERE c.name=ANY($2))::int AS broad,
        count(*) FILTER(WHERE c.name<>ALL($2))::int AS negative,count(*) FILTER(WHERE c.id IS NULL)::int AS empty,
        count(*) FILTER(WHERE c.name='Финансы')::int AS selected,
        count(*) FILTER(WHERE c.name<>'Закупки')::int AS alternate,
        count(*) FILTER(WHERE c.name IN ('Склад','Найм'))::int AS named
      FROM issues i LEFT JOIN issue_categories l ON l.issue_id=i.id LEFT JOIN project_issue_categories c ON c.id=l.category_id
      WHERE i.project_id=$1`, [projectId, businessQueryValues.category]),
    pool.query<SelectionCounts>(`SELECT count(*) FILTER(WHERE matches)::int AS broad,count(*) FILTER(WHERE NOT matches)::int AS negative,
        ((SELECT count(*) FROM issues WHERE project_id=$1)-count(*))::int AS empty,
        count(*) FILTER(WHERE selected)::int AS selected,count(*) FILTER(WHERE NOT excluded)::int AS alternate
      FROM (SELECT l.issue_id,bool_or(g.name=ANY($2)) AS matches,bool_or(g.name='Цель 7') AS selected,
        bool_or(g.name='Цель 3') AS excluded
        FROM goal_issue_links l JOIN project_goals g ON g.id=l.goal_id WHERE g.project_id=$1 GROUP BY l.issue_id) roster`,
    [projectId, businessQueryValues.goals]),
    pool.query<SelectionCounts>(`SELECT count(*) FILTER(WHERE state IN ('pending','declined'))::int AS broad,
        count(*) FILTER(WHERE state NOT IN ('pending','declined'))::int AS negative,
        ((SELECT count(*) FROM issues WHERE project_id=$1)-count(*))::int AS empty,
        count(*) FILTER(WHERE state='pending')::int AS selected,count(*) FILTER(WHERE state<>'approved')::int AS alternate
      FROM workflow_approval_rounds WHERE project_id=$1 AND latest`, [projectId]),
    pool.query<SelectionCounts>(`SELECT count(*) FILTER(WHERE matches)::int AS broad,count(*) FILTER(WHERE NOT matches)::int AS negative,
        ((SELECT count(*) FROM issues WHERE project_id=$1)-count(*))::int AS empty,
        count(*) FILTER(WHERE selected)::int AS selected,count(*) FILTER(WHERE NOT selected)::int AS alternate,
        count(*) FILTER(WHERE matches AND state<>'declined')::int AS named
      FROM (SELECT r.state,bool_or(u.name=ANY($2)) AS matches,bool_or(u.name='Согласующий 17') AS selected
        FROM workflow_approval_rounds r JOIN workflow_approval_people a ON a.round_id=r.id JOIN users u ON u.id=a.user_id
        WHERE r.project_id=$1 AND r.latest AND a.removed_at IS NULL GROUP BY r.id) roster`,
    [projectId, businessQueryValues.approver]),
  ]);
  return {category: category.rows[0]!, goals: goals.rows[0]!, approvalStatus: approvalStatus.rows[0]!, approver: approver.rows[0]!};
}
