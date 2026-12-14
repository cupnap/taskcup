import { Pool } from 'pg';
import { projectKeySchema } from '@taskcup/shared';
import { maintenanceTransaction } from './core/transaction-settings';

const workloadTitles = [
  'Сверить данные курьеров после импорта из терминала',
  'Поправить отображение времени в истории перемещений',
  'Уточнить порядок выдачи крупногабаритных заказов',
  'Перенести сводку отслеживания на новые события',
  'Разобрать повторное списание при отмене доставки',
  'Добавить отчёт о загрузке областных складов',
  'Восстановить уведомления при возврате отправления',
];

type SeedOptions = {
  analyze?: boolean;
  today?: string;
  duePeakMonth?: string;
  issueValues?: {typeId?: string; statusId?: string; priorityId?: string; resolutionId?: string};
  // A fixed clock gives response fixtures repeatable dates and tie-breaking IDs.
  fixtureClock?: string;
};

export async function seedPerfIssues(
  pool: Pool, projectKey = 'PERF', targetCount = 50_000, {analyze = true, issueValues, fixtureClock, today, duePeakMonth}: SeedOptions = {},
) {
  const key = projectKeySchema.parse(projectKey);
  const result = await maintenanceTransaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(8351953)');
    const {rows: [owner]} = await client.query<{id: string}>(
      `INSERT INTO users(email,name) VALUES ('perf@taskcup.test','Инспектор Накладных')
       ON CONFLICT(email) DO UPDATE SET email=excluded.email RETURNING id`,
    );
    const {rows: [project]} = await client.query<{id: string}>(
      `INSERT INTO projects(key,name,lead_id) VALUES ($1,'Платформа управления доставкой',$2)
       ON CONFLICT(key) DO UPDATE SET key=excluded.key
       WHERE projects.lead_id=excluded.lead_id RETURNING id`,
      [key, owner!.id],
    );
    if (!project) throw Error('Choose a key reserved for the performance dataset');
    await client.query(
      `INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'admin')
       ON CONFLICT DO NOTHING`, [project.id, owner!.id],
    );
    const {rows: [counter]} = await client.query<{last_number: number}>(
      'SELECT last_number FROM issue_counters WHERE project_id=$1 FOR UPDATE', [project.id],
    );
    const last = counter!.last_number;
    const {rows: [counts]} = await client.query<{count: number}>(
      'SELECT count(*)::int FROM issues WHERE project_id=$1 AND deleted_at IS NULL', [project.id],
    );
    const end = last + Math.max(0, targetCount - counts!.count);
    const inserted = await client.query(
      `INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,description,author_id,
          assignee_id,labels,due_date,created_at,updated_at,resolved_at,resolution_id)
        SELECT CASE WHEN $10::timestamptz IS NULL THEN gen_random_uuid() ELSE md5($11::text||'-'||n)::uuid END,
          $1,n,t.id,s.id,p.id,($5::text[])[1+n%cardinality($5::text[])] || ' · ' || n,
          CASE WHEN n%4=0 THEN '' ELSE repeat('Проверить накладную и сохранить номер маршрута. ', 3+n%8) END,
          $2::uuid,CASE WHEN n%3<>0 THEN $2::uuid END,
          CASE WHEN n%3=0 THEN ARRAY['склад','эксплуатация'] ELSE ARRAY['доставка'] END,
          CASE WHEN n%5=0 THEN NULL WHEN $13::date IS NOT NULL AND n%10 IN (6,7,8) THEN $13::date+13+n%3
            ELSE coalesce(coalesce($12::date,$10::timestamptz::date),current_date)+(n%90)-30 END,
          coalesce($10::timestamptz+n*interval '1 microsecond',clock_timestamp())-(n%180)*interval '1 day',
          coalesce($10::timestamptz+n*interval '1 microsecond',clock_timestamp())-(n%180)*interval '1 day',
          CASE WHEN s.category='done' THEN
            coalesce($10::timestamptz+n*interval '1 microsecond',clock_timestamp())-(n%180)*interval '1 day' END,$9::uuid
        FROM generate_series($3::int,$4::int) n
        JOIN issue_types t ON t.project_id=$1 AND (CASE WHEN $6::uuid IS NULL THEN t.position=2+n%3 ELSE t.id=$6 END)
        JOIN issue_statuses s ON s.project_id=$1 AND (CASE WHEN $7::uuid IS NULL THEN s.position=1+n%3 ELSE s.id=$7 END)
        JOIN issue_priorities p ON CASE WHEN $8::uuid IS NULL THEN p.position=1+n%5 ELSE p.id=$8 END`,
      [project.id, owner!.id, last + 1, end, workloadTitles,
        issueValues?.typeId ?? null, issueValues?.statusId ?? null, issueValues?.priorityId ?? null,
        issueValues?.resolutionId ?? null, fixtureClock ?? null, key, today ?? null, duePeakMonth ? duePeakMonth + '-01' : null],
    );
    if (inserted.rowCount !== end - last) throw Error('Performance project issue options have changed');
    await client.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1', [project.id, end]);
    return {id: project.id, key, ownerId: owner!.id, lastNumber: end};
  });
  if (analyze) await pool.query('ANALYZE issues');
  return result;
}
if (require.main === module) {
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  void seedPerfIssues(pool, process.env.PERF_PROJECT_KEY)
    .then(({key}) => console.log(`Prepared project ${key} with 50,000 issues`))
    .finally(() => pool.end());
}
