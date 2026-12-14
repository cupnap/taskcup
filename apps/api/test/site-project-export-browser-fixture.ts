import assert from 'node:assert/strict';
import { Pool } from 'pg';

export async function seedProjectExportBrowser(project:string,author:string,connectionString:string) {
  assert.equal(new URL(connectionString).hostname,'postgres','Use the isolated Compose e2e database');
  const pool = new Pool({connectionString,options:'-c transaction_timeout=0'});
  try {
    const {rows:[epic]} = await pool.query<{id:string}>(
      'SELECT id FROM issue_types WHERE project_id=$1 AND hierarchy_level=1',[project]);
    assert.ok(epic);
    // Install parents first so the fixture can write children with their final parent in one pass.
    for (const first of [100_001,1]) {
      for (let start=first;start<first+100_000;start+=10_000) {
        await pool.query(`INSERT INTO issues(project_id,number,title,description,author_id,type_id,status_id,priority_id,labels,parent_id)
        SELECT $1,n,(ARRAY['Сверить накладную','Запланировать отгрузку','Обновить журнал приёмки'])[1+n%3]||' № '||n,
          CASE WHEN n%4=0 THEN '' ELSE repeat('Сверить контейнеры с актом передачи. ',n%9+1) END,
          $2,CASE WHEN n>100000 THEN $5 ELSE t.id END,s.id,p.id,
          CASE WHEN n%5=0 THEN ARRAY['склад','доставка'] ELSE ARRAY[]::text[] END,parent.id
        FROM generate_series($3::int,$4::int) n JOIN issue_types t ON t.project_id=$1 AND t.is_default
        JOIN issue_statuses s ON s.project_id=$1 AND s.position=1+n%3
        JOIN issue_priorities p ON p.position=1+n%5
        LEFT JOIN issues parent ON $3::int<=100000 AND parent.project_id=$1 AND parent.number=n+100000`,
        [project,author,start,start+9999,epic.id]);
      }
      await pool.query('ANALYZE issues');
    }
    await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
      SELECT id,parent_id,'blocks' FROM issues WHERE project_id=$1 AND number<=100000 AND number%2=0`,[project]);
    await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body)
      SELECT id,$2,'Пересчёт выполнен по акту передачи № '||number FROM issues
      WHERE project_id=$1 AND number%5=0`,[project,author]);
    await pool.query('UPDATE issue_counters SET last_number=200000 WHERE project_id=$1',[project]);
    await pool.query('ANALYZE issues, issue_links, issue_comments');
    const {rows:[counts]} = await pool.query(`SELECT
      (SELECT count(*)::int FROM issues WHERE project_id=$1) AS issues,
      (SELECT count(*)::int FROM issues WHERE project_id=$1 AND parent_id IS NOT NULL) AS parents,
      (SELECT count(*)::int FROM issue_links l JOIN issues i ON i.id=l.source_id WHERE i.project_id=$1) AS links,
      (SELECT count(*)::int FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1) AS comments`,[project]);
    assert.deepEqual(counts,{issues:200_000,parents:100_000,links:50_000,comments:40_000});
  } finally { await pool.end(); }
}
