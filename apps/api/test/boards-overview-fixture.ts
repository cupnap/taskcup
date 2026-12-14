import type {TestDataset} from './harness';

export const sizes: Record<string, number> = {HET: 150_000, HEU: 50_000, WAA: 2_500, WAB: 1_500, WAC: 1_000, WAD: 900, WAE: 600, WAF: 500, WAG: 300, WAH: 200};
export const hasCounts = "SELECT 1 WHERE to_regclass('board_issue_counts') IS NOT NULL";

export const overviewDataset: TestDataset = {
  name: 'boardoverviewplan',
  sources: [__filename],
  async build(pool) {
    const {rows: people} = await pool.query<{id: string}>(
      `INSERT INTO users(email,name) SELECT 'hetero-'||n||'@example.test','Сотрудник склада № '||n
       FROM generate_series(1,80) n RETURNING id`);
    const actors = people.map(({id}) => id);
    const {rows: projects} = await pool.query<{id: string; key: string}>(
      `INSERT INTO projects(key,name,lead_id) SELECT key,'Неоднородный проект '||key,$1 FROM unnest($2::text[]) key
       ORDER BY key RETURNING id,key`, [actors[0], Object.keys(sizes)]);
    await pool.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
    await pool.query('ALTER TABLE query_document_issue_rows SET (autovacuum_enabled=false)');
    await pool.query('ALTER TABLE board_sprint_history SET (autovacuum_enabled=false)');
    if ((await pool.query(hasCounts)).rowCount) await pool.query('ALTER TABLE board_issue_counts SET (autovacuum_enabled=false)');
    for (const project of projects) {
      await pool.query("INSERT INTO project_members SELECT $1,id,'member' FROM unnest($2::uuid[]) id", [project.id, actors]);
      const {rows: [level]} = await pool.query<{id: string}>(
        "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Коммерческая тайна',ARRAY['role:admin']) RETURNING id",
        [project.id]);
      const {rows: sprints} = await pool.query<{id: string}>(
        `INSERT INTO board_sprints(project_id,board_id,name,status,started_at,completed_at)
         SELECT b.project_id,b.id,s.name,s.status,CASE WHEN s.status<>'planned' THEN now()-interval '30 days' END,
           CASE WHEN s.status='completed' THEN now()-interval '10 days' END
         FROM boards b CROSS JOIN (VALUES (1,'Спринт 41','completed'),(2,'Спринт 42','completed'),(3,'Спринт 43','active'),
           (4,'Спринт 44','planned'),(5,'Спринт 45','planned'),(6,'Спринт 46','planned')) s(n,name,status)
         WHERE b.project_id=$1 ORDER BY s.n RETURNING id`, [project.id]);
      const size = sizes[project.key]!;
      for (let first = 1; first <= size; first += 10_000) {
        await pool.query(
          `WITH c AS (
             SELECT ARRAY(SELECT id FROM issue_types WHERE project_id=$1 AND NOT (epic OR subtask) ORDER BY position,id) AS types,
                    ARRAY(SELECT id FROM issue_priorities ORDER BY position,id) AS priorities,
                    ARRAY(SELECT id FROM issue_statuses WHERE project_id=$1 ORDER BY position,id) AS statuses
           ), h AS (
             SELECT n,abs(hashtext(n::text||'t')::bigint)::bigint AS ht,abs(hashtext(n::text||'p')::bigint)::bigint AS hp,
               abs(hashtext(n::text||'s')::bigint)::bigint AS hs,abs(hashtext(n::text||'a')::bigint)::bigint AS ha,
               abs(hashtext(n::text||'r')::bigint)::bigint AS hr,abs(hashtext(n::text||'l')::bigint)::bigint AS hl,
               abs(hashtext(n::text||'q')::bigint)::bigint AS hq,abs(hashtext(n::text||'e')::bigint)::bigint AS he
             FROM generate_series($4::int,$5::int) n
           )
           INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id,labels,story_points,
             board_sprint_id,security_level_id)
           SELECT $1,n,(ARRAY['Сверить накладную рейса № ','Проверить пломбы контейнера № ','Согласовать окно разгрузки № ',
               'Уточнить таможенный код партии № '])[1+ht%4]||n,
             types[1+ht%cardinality(types)],statuses[1+hs%cardinality(statuses)],priorities[1+hp%cardinality(priorities)],
             ($2::uuid[])[1+hr%80],CASE WHEN ha%10<3 THEN NULL ELSE ($2::uuid[])[1+ha%80] END,
             CASE WHEN hl%100<35 THEN '{}'::text[] ELSE ARRAY(
               SELECT DISTINCT 'тег-'||floor(400*power((abs(hashtext(n::text||':'||k)::bigint)%10000)/10000.0,2))::int
               FROM generate_series(1,1+hl%4) k ORDER BY 1) END,
             CASE WHEN hq%10<3 THEN NULL ELSE (ARRAY[1,2,3,5,8,13,0.5])[1+hq%7] END,
             CASE WHEN hs%100<8 THEN ($3::uuid[])[3] WHEN hs%100<18 THEN ($3::uuid[])[4+hs%3]
                  WHEN hs%100<28 THEN ($3::uuid[])[1+hs%2] END,
             CASE WHEN he%100<5 THEN $6::uuid END
           FROM c CROSS JOIN h`,
          [project.id, actors, sprints.map(({id}) => id), first, Math.min(first + 9_999, size), level!.id],
        );
      }
      await pool.query(
        `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id,labels,parent_id,story_points)
         SELECT $1,$2+n,'Подзадача разгрузки № '||n,t.id,
           (ARRAY(SELECT id FROM issue_statuses WHERE project_id=$1 ORDER BY position,id))[1+n%3],p.priority_id,
           ($3::uuid[])[1+n%80],($3::uuid[])[1+(n*7)%80],p.labels,p.id,(n%3)::numeric
         FROM generate_series(1,$4::int) n
         JOIN issues p ON p.project_id=$1 AND p.number=1+(n*37)%$2
         CROSS JOIN LATERAL (SELECT id FROM issue_types WHERE project_id=$1 AND subtask ORDER BY id LIMIT 1) t`,
        [project.id, size, actors, Math.round(size / 40)],
      );
    }
  },
};
