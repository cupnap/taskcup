import { Client } from 'pg';

// This connection exists only on the temporary Compose e2e network.
export async function pluginPerfFixture(projectId:string) {
  const url=new URL(process.env.PLUGIN_PERF_DATABASE_URL!);
  if (url.hostname!=='postgres') throw Error('The disposable e2e database is required');
  const db=new Client({connectionString:url.href});
  await db.connect();
  await db.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
  await db.query('ANALYZE issues');
  await db.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT i.project_id,n,i.type_id,i.status_id,i.priority_id,'Заказ на планирование маршрута '||n,i.author_id
    FROM issues i CROSS JOIN generate_series(2,3001) AS n WHERE i.project_id=$1 AND i.number=1`,[projectId]);
  return db;
}
