import {resolve} from 'node:path';
import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {disablePerfAutoAnalyze} from './perf-stats';

// An instance of 228,000 issues: four large projects outside any plan and four
// plan projects with hierarchy, security levels, target dates, versions and
// sprints, some plan issues in the sprints of foreign projects, and links.
export const plansInstanceTables = ['issues','issue_links','release_issue_versions','plan_drafts','project_members','board_sprints','release_versions','permission_levels'];
export const outsideProjects = [['HARBOR',50_000],['CARGO',50_000],['RAILS',50_000],['DEPOT',50_000]] as const;
export const insideProjects = [['PLANA',9_000],['PLANB',7_000],['SMALLC',3_000],['PLANEXT',9_000]] as const;

async function chunks(pool: Pool, id: string, size: number, step: number, statements: string[]) {
  const client = await pool.connect();
  try {
    await client.query('SET enable_seqscan=off');
    for (let from = 1; from <= size; from += step)
      for (const sql of statements) await client.query(sql,[id,from,from+step-1]);
  } finally {
    await client.query('RESET enable_seqscan');
    client.release();
  }
}

async function sprintsAndVersions(pool: Pool, ids: string[]) {
  await pool.query(
    `INSERT INTO release_versions(project_id,name,position,start_date,release_date)
     SELECT p,'Выпуск '||n,n,CASE WHEN n%4<>0 THEN date '2029-01-01'+n*14 END,
       CASE WHEN n%5<>0 THEN date '2029-01-14'+n*14 END
     FROM unnest($1::uuid[]) p CROSS JOIN generate_series(1,10) n`,[ids]);
  await pool.query(`INSERT INTO boards(project_id,name,kind) SELECT p,'Спринты','scrum' FROM unnest($1::uuid[]) p`,[ids]);
  await pool.query(
    `INSERT INTO board_sprints(project_id,board_id,name,status,start_date,end_date)
     SELECT b.project_id,b.id,'Спринт '||n,'planned',
       CASE WHEN n%6<>0 THEN date '2029-01-01'+n*14 END,CASE WHEN n%6<>0 THEN date '2029-01-13'+n*14 END
     FROM boards b CROSS JOIN generate_series(1,20) n WHERE b.project_id=ANY($1::uuid[]) AND b.name='Спринты'`,[ids]);
}

export const plansInstance: TestDataset = {
  name:'plansinstance',
  sources:[__filename,resolve(__dirname,'../src/seed-perf.ts'),resolve(__dirname,'perf-stats.ts')],
  async build(pool) {
    await disablePerfAutoAnalyze(pool,plansInstanceTables);
    const projects = new Map<string,{id:string;size:number}>();
    for (const [key,size] of [...outsideProjects,...insideProjects])
      projects.set(key,{id:(await seedPerfIssues(pool,key,size,{analyze:false})).id,size});
    await sprintsAndVersions(pool,[...projects.values()].map(({id}) => id));
    for (const {id,size} of projects.values()) await chunks(pool,id,size,5000,[
      `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
       SELECT i.project_id,i.id,'fixVersions',v.id FROM issues i JOIN release_versions v ON v.project_id=i.project_id AND v.position=1+i.number%10
       WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND i.number%3<>0`,
      `UPDATE issues i SET board_sprint_id=s.id FROM board_sprints s
       WHERE i.project_id=$1 AND i.number BETWEEN $2 AND $3 AND s.project_id=i.project_id
         AND s.name='Спринт '||(1+i.number%20) AND i.number%4<>0`,
      `INSERT INTO issue_links(source_id,target_id,kind)
       SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1
       WHERE a.project_id=$1 AND a.number BETWEEN $2 AND $3 AND a.number%7=0`,
    ]);
    for (const [key] of outsideProjects) await chunks(pool,projects.get(key)!.id,50_000,10_000,[
      `INSERT INTO issue_links(source_id,target_id,kind)
       SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+2
       WHERE a.project_id=$1 AND a.number BETWEEN $2 AND $3`,
    ]);
    // Cross-project sprints: plan issues planned in the sprints of other teams.
    for (const [key,foreign,modulo] of [['PLANA','HARBOR',11],['PLANB','CARGO',13],['SMALLC','RAILS',9]] as const)
      await pool.query(`UPDATE issues i SET board_sprint_id=s.id FROM board_sprints s
        WHERE i.project_id=$1 AND s.project_id=$2 AND s.name='Спринт '||(1+i.number%20) AND i.number%$3=0`,
      [projects.get(key)!.id,projects.get(foreign)!.id,modulo]);
    const plan = insideProjects.map(([key]) => projects.get(key)!.id);
    await pool.query(`UPDATE issues c SET parent_id=p.id FROM issues p
      WHERE c.project_id=ANY($1::uuid[]) AND p.project_id=c.project_id AND p.number=c.number-c.number%50+1 AND c.number%50<>1`,[plan]);
    await pool.query(`UPDATE issues SET target_start=date '2029-02-01'+number%120,target_end=date '2029-02-01'+number%120+number%40
      WHERE project_id=ANY($1::uuid[]) AND number%5=0`,[[...projects.values()].map(({id}) => id)]);
    await pool.query(
      `WITH l AS (INSERT INTO permission_levels(project_id,name,principals)
         SELECT p,'Только администраторы',ARRAY['role:admin'] FROM unnest($1::uuid[]) p RETURNING id,project_id)
       UPDATE issues i SET security_level_id=l.id FROM l WHERE i.project_id=l.project_id AND i.number%100=7`,[plan]);
  },
};
