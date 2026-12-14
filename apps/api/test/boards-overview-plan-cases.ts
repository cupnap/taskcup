import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import type {TestContext} from 'node:test';
import {Client} from 'pg';
import type {NextFunction, Request, Response} from 'express';
import type {Board, BoardOverview} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {hasCounts, overviewDataset, sizes} from './boards-overview-fixture';
import {seedPool} from './perf-datasets';
import {issueFixture, response} from './issues-fixture';
import {issueHeapBlocks} from './updated-page-plan-budget';
import {Backfills} from '../src/core/backfills';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {BoardCountRecovery} from '../src/modules/boards/count-backfill';

type Statement = {text: string; values: unknown[]};
type Plan = {
  'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number; 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number;
  'Local Hit Blocks'?: number; 'Local Read Blocks'?: number; 'Temp Read Blocks'?: number; 'Temp Written Blocks'?: number;
  Plans?: Plan[];
};
function nodes(plan:Plan):Plan[] { return [plan, ...(plan.Plans ?? []).flatMap(nodes)]; }
const blocks = (p:Plan) => (p['Shared Hit Blocks']??0)+(p['Shared Read Blocks']??0);

// Without counters (crash recovery, a promoted standby, the backfill) the overview reads the issues with the base
// queries. The previous release measured in the same session as the branch on this fixture, stale and fresh. The branch
// stayed within +0.2% of it in every case but stale ten-projects (+4.0%, the same plan: more blocks under the
// compact rows scan), so the bound allows 5%.
const lostBaseline: Record<string, readonly [number, number]> = {
  'tiny-project':[7927,7906], 'project-50k':[10069,10048], 'project-150k':[10805,10784],
  // A stale toolbar filter walks the rank index with the same SQL; on this fixture the base read 73 119, 83 840 and
  // 383 545 blocks (HEU) and 546 838, 853 266 and 876 745 (HET) in three sessions. The largest is the bound.
  'mine-50k':[383545,8170], 'mine-150k':[876745,16008], 'label-HEU':[383545,8170], 'label-HET':[876745,16008],
  'tql-label-not':[61003,19885], 'tql-user-or-label':[59599,8900], 'tql-priority':[59817,18699],
  'tql-multi-label':[59651,13776], 'ten-projects':[11220,11199], 'personal-project':[9816,9795],
  'personal-project-HEU':[9771,9750], 'personal-mine-HEU':[27108,7872], 'personal-mine-HET':[57668,15019],
  'tql-priority-two-labels':[59024,13149], 'tql-three-labels':[59671,15874],
};
const lostTolerance = 1.05;
// For a project holding most issues the bitmap and sequential costs differ by
// a few percent, so the statistics sample decides between them. Both take the
// same time; a single heap pass plus a fifth for the rest bounds either plan.
const fullPassShare = 0.5, fullPassOverhead = 1.2;

export async function overviewPlans(t: TestContext, lost = false) {
  const previousTimeout = process.env.QUERY_TIMEOUT_MS;
  process.env.QUERY_TIMEOUT_MS = '12000';
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.QUERY_TIMEOUT_MS;
    else process.env.QUERY_TIMEOUT_MS = previousTimeout;
  });
  const scope = new AsyncLocalStorage<true>();
  const f = await issueFixture(t, async () => {
    const app = await createApp();
    app.use((req:Request,_res:Response,next:NextFunction) =>
      req.path.endsWith('/overview') ? scope.run(true,next) : next());
    return app;
  }, overviewDataset);
  const {pool} = f.db;
  if (lost) {
    await f.app.get(BoardCountRecovery).onModuleDestroy();
    await f.app.get(Backfills).onModuleDestroy();
    await pool.query('TRUNCATE board_issue_counts, board_issue_count_initialized, board_issue_count_ready');
  }
  const keys = Object.keys(sizes);
  await pool.query("INSERT INTO project_members SELECT id,$1,'admin' FROM projects WHERE key=ANY($2::text[])", [f.admin.id,keys]);
  await pool.query("INSERT INTO project_members SELECT id,$1,'member' FROM projects WHERE key=ANY($2::text[])", [f.member.id,keys]);
  const {rows: projects} = await pool.query<{id:string; key:string; board:string; permission_scheme_id:string}>(
    "SELECT p.id,p.key,b.id AS board,p.permission_scheme_id FROM projects p JOIN boards b ON b.project_id=p.id AND b.kind='scrum' WHERE p.key=ANY($1::text[]) ORDER BY p.key", [keys]);
  assert.equal(projects.length,10);
  const [het,heu] = projects;
  const setup = seedPool();
  try {
    await setup.query("UPDATE issues SET assignee_id=CASE WHEN number%97=0 THEN $1::uuid ELSE $2::uuid END WHERE project_id=ANY($3::uuid[]) AND (number%97=0 OR number%101=0)",
      [f.admin.id,f.member.id,[het!.id,heu!.id]]);
  } finally { await setup.end(); }
  const filterBoard = async (q:string) => {
    const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{name:q, q, share:{kind:'all'}}),201);
    return (await response<Board>(await f.request(f.admin,'/projects/'+het!.id+'/boards','POST',{name:q,kind:'scrum',filterId}),201)).id;
  };
  const mkboard = (where:string, which=keys.slice(0,2)) => filterBoard('project in ('+which.join(', ')+')'+(where ? ' AND '+where : ''));
  const two = [het!.key,heu!.key];
  const getPriority = await pool.query<{id:string; name:string}>('SELECT id,name FROM issue_priorities ORDER BY position DESC LIMIT 1');
  const priority = getPriority.rows[0]!;
  const cases = [
    {name:'tiny-project',board:projects.at(-1)!.board,keys:[projects.at(-1)!.key]},
    {name:'project-50k',board:heu!.board,keys:[heu!.key]},
    {name:'project-150k',board:het!.board,keys:[het!.key]},
    {name:'mine-50k',board:heu!.board,suffix:'?mine=true',keys:[heu!.key],toolbar:'i.assignee_id=c.uid'},
    {name:'mine-150k',board:het!.board,suffix:'?mine=true',keys:[het!.key],toolbar:'i.assignee_id=c.uid'},
    ...[heu!,het!].map(project=>({name:'label-'+project.key,board:project.board,keys:[project.key],
      suffix:'?label='+encodeURIComponent('тег-2'),toolbar:"i.labels @> ARRAY['тег-2']"})),
    {name:'tql-label-not',board:await mkboard('labels != "тег-1"'),keys:two,where:"NOT i.labels @> ARRAY['тег-1']"},
    {name:'tql-user-or-label',board:await mkboard('(assignee = currentUser() OR labels = "тег-3")'),
      keys:two,where:"(i.assignee_id=c.uid OR i.labels @> ARRAY['тег-3'])"},
    {name:'tql-priority',board:await mkboard('priority = "'+priority.name+'"'),keys:two,where:"i.priority_id=c.priority"},
    {name:'tql-multi-label',board:await mkboard('(labels = "тег-1" OR labels = "тег-2")'),keys:two,
      where:"i.labels && ARRAY['тег-1','тег-2']"},
    {name:'ten-projects',board:await mkboard('',keys),keys},
    {name:'personal-project',board:het!.board,keys:[het!.key],personal:true},
    {name:'personal-project-HEU',board:heu!.board,keys:[heu!.key],personal:true},
    ...[heu!,het!].map(project=>({name:'personal-mine-'+project.key,board:project.board,keys:[project.key],personal:true,
      suffix:'?mine=true',toolbar:'i.assignee_id=c.uid'})),
    {name:'tql-priority-two-labels',board:await mkboard('priority = "'+priority.name+'" AND (labels = "тег-1" OR labels = "тег-2")'),
      keys:two,where:"i.priority_id=c.priority AND i.labels && ARRAY['тег-1','тег-2']"},
    {name:'tql-three-labels',board:await mkboard('(labels = "тег-1" OR labels = "тег-2" OR labels = "тег-3")'),keys:two,
      where:"i.labels && ARRAY['тег-1','тег-2','тег-3']"},
  ];

  const heapBlocks = await issueHeapBlocks(pool);
  const issueTotal = Object.values(sizes).reduce((sum,size)=>sum+size,0);
  const query = Client.prototype.query;
  let statements:Statement[]|undefined;
  Client.prototype.query = function (this:Client,...args:unknown[]) {
    const [config,values]=args as [string | {text?:string;values?:unknown[]},unknown[]|undefined];
    const text=typeof config==='string' ? config : config?.text;
    if (statements && scope.getStore() && text && /^\s*(WITH|SELECT|SET LOCAL max_parallel_workers_per_gather)\b/i.test(text))
      statements.push({text,values:(typeof config==='string'?values:config.values)??[]});
    return (query as (...rest:unknown[])=>unknown).apply(this,args);
  } as typeof query;
  t.after(()=>{Client.prototype.query=query;});
  const sorted=(rs:BoardOverview['backlog'])=>[...rs].sort((a,b)=>String(a.sprintId).localeCompare(String(b.sprintId)));
  const tags = await pool.query<{total:string; labels:string; people:string; active_children:string}>(`
    SELECT (SELECT count(*) FROM issues WHERE project_id IN (SELECT id FROM projects WHERE key IN ('HET','HEU'))) AS total,
      (SELECT count(DISTINCT label) FROM issues i CROSS JOIN LATERAL unnest(i.labels) label) AS labels,
      (SELECT count(*) FROM users WHERE email LIKE 'hetero-%') AS people,
      (SELECT count(*) FROM board_sprint_history h JOIN board_sprints sp ON sp.id=h.sprint_id AND sp.status='active'
         WHERE h.subtask AND h.left_at IS NULL) AS active_children`);
  t.diagnostic('fixture '+JSON.stringify(tags.rows[0]));

  // Shared hit + read blocks from the previous release on this same fixture, with stale
  // and fresh statistics respectively. Each case must also fit its own bound.
  const baseline: Record<string, readonly [number, number]> = {
    'tiny-project':[7935,7893], 'project-50k':[10077,10035], 'project-150k':[10813,10771],
    'mine-50k':[383545,8678], 'mine-150k':[546838,15993], 'label-HEU':[383543,8155], 'label-HET':[546838,15993],
    'tql-label-not':[60832,20264], 'tql-user-or-label':[59428,9352], 'tql-priority':[59646,18684],
    'tql-multi-label':[59603,13761], 'ten-projects':[11228,11185], 'personal-project':[9824,9782],
    'personal-project-HEU':[9686,9635], 'personal-mine-HEU':[27042,7763], 'personal-mine-HET':[57599,14910],
    'tql-priority-two-labels':[59002,13060], 'tql-three-labels':[59635,15765],
  };
  const failures:string[]=[];
  const measure = async (mode:string) => {
    let tiny: {blocks:number; value:BoardOverview}|undefined;
    let closedRead: {blocks:number; name:string}|undefined;
    let smallerBuckets = 0;
    // Each scope check compares with a repeated measurement right before it, after a warm-up read: the first
    // small-board read after the large cases cost 1 820 blocks once and 1 322 on every repeat (stale).
    const variants=[...cases,...['tiny-control','tiny-control','tiny-other-sprints-completed','tiny-control','tiny-with-500-unrelated-planned']
      .map(name=>({...cases[0]!,name}))];
    const schemes=projects.map(project=>project.permission_scheme_id);
    const {rows: rules}=await pool.query<{scheme_id:string; principals:string[]}>(
      "SELECT scheme_id,principals FROM permission_rules WHERE scheme_id=ANY($1::uuid[]) AND action='issue.view'",[schemes]);
    const closed:string[]=[];
    let planned:string[]=[];
    try {

      for (const c of variants) {
        if (c.name==='tiny-other-sprints-completed') {
          const {rows}=await pool.query<{id:string}>(`UPDATE board_sprints SET status='completed',completed_at=now()
            WHERE status='active' AND project_id NOT IN (SELECT id FROM projects WHERE key=ANY($1::text[])) RETURNING id`,[c.keys]);
          closed.push(...rows.map(({id})=>id));
          assert.equal(closed.length,9);
        }
        if (c.name==='tiny-with-500-unrelated-planned') {
          const {rows}=await pool.query<{id:string}>(`INSERT INTO board_sprints(project_id,board_id,name,status)
            SELECT $1,$2,'Спринт чужого проекта '||n,'planned' FROM generate_series(1,500) n RETURNING id`,[het!.id,het!.board]);
          planned=rows.map(({id})=>id);
          if (mode==='fresh') await pool.query('ANALYZE board_sprints');
        }
        const actor=c.personal ? f.member : f.admin;
        if (c.personal) {
          await pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin','author','assignee'] WHERE scheme_id=ANY($1::uuid[]) AND action='issue.view'",[schemes]);
        }
        const capture:Statement[]=[];
        statements=capture;
        const res=await f.request(actor,'/boards/'+c.board+'/overview'+(c.suffix??''));
        const payload=await res.text();
        statements=undefined;
        const reads=capture.filter(({text})=>!/^SET LOCAL\b/.test(text)).length;
        const counter=capture.filter(({text})=>/\bAS "wipCount"/i.test(text));
        t.diagnostic(mode+' '+c.name+' HTTP='+res.status+' SELECT='+reads+' counters='+counter.length+(res.ok?'':' '+payload));
        assert.equal(res.status,200,payload);
        assert.ok(reads<=25,'overview SELECT count: '+reads);
        assert.equal(counter.length,1);
        const value=JSON.parse(payload) as BoardOverview;
        const expected=await pool.query<BoardOverview['backlog'][number]>(`
          WITH c AS (SELECT $1::text[] AS keys,$2::uuid AS uid,$3::uuid AS priority)
          SELECT sp.id AS "sprintId",count(*) FILTER(WHERE ${c.toolbar??'true'})::int AS count,
            coalesce(sum(i.story_points::numeric) FILTER(WHERE ${c.toolbar??'true'}),0)::double precision AS points
          FROM issues i JOIN projects p ON p.id=i.project_id
          JOIN issue_types it ON it.id=i.type_id AND NOT it.epic AND NOT it.subtask
          JOIN issue_statuses st ON st.id=i.status_id
          LEFT JOIN board_sprints sp ON sp.id=i.board_sprint_id AND sp.deleted_at IS NULL
          CROSS JOIN c WHERE p.key=ANY(c.keys) AND i.deleted_at IS NULL AND i.archived_at IS NULL
            AND ((sp.id IS NULL AND st.category<>'done') OR sp.status IN ('planned','active'))
            AND (${c.where??'true'})
            ${c.personal?'AND i.security_level_id IS NULL AND (i.author_id=c.uid OR i.assignee_id=c.uid)':''}
          GROUP BY sp.id`,[c.keys,actor.id,priority.id]);
        assert.deepEqual(sorted(value.backlog),sorted(expected.rows),mode+' '+c.name+' differs from direct SQL');
        const {text,values}=counter[0]!;
        const {rows:[data]}=await maintenanceTransaction(pool,async planClient => {
          for (const statement of capture.filter(({text}) => /^SET LOCAL\b/.test(text)))
            await planClient.query(statement.text,statement.values);
          return planClient.query<{'QUERY PLAN':[{Plan:Plan}]}>(
            'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+text,values);
        });
        const plan=data!['QUERY PLAN'][0].Plan;
        const details:Record<string,{rows:number;loops:number;blocks:number}> = {};
        for (const node of nodes(plan)) {
          const relation = node['Relation Name'];
          const index = node['Index Name'];
          if (!node['Actual Loops'] ||
              !(relation && /^(issues|query_document_issue_rows|board_issue_count.*|board_sprint_history)$/.test(relation) ||
              (!relation && index && /^(issues|query_document_issue_rows|board_issue_count.*|board_.*sprint|board_open_subtasks)/.test(index)))) continue;
          const key=(relation??'index')+':'+(index??node['Node Type']);
          const prev=details[key]??{rows:0,loops:0,blocks:0};
          prev.loops+=node['Actual Loops'];
          prev.rows+=node['Actual Loops']*(node['Actual Rows']+(node['Rows Removed by Filter']??0)+(node['Rows Removed by Index Recheck']??0));
          prev.blocks+=blocks(node);
          details[key]=prev;
        }
        t.diagnostic(mode+' '+c.name+' sharedBlocks='+blocks(plan)+' readBlocks='+(plan['Shared Read Blocks']??0)+
          ' tempWritten='+(plan['Temp Written Blocks']??0)+' '+JSON.stringify(details));
        const used=blocks(plan);
        const base=(lost ? lostBaseline : baseline)[c.name]?.[mode==='stale'?0:1];
        // Before the first ANALYZE the planner reads the triple label intersection through a whole partial
        // B-tree instead of the label index: that stale case is bounded by the base.
        const unanalyzedTriple = c.name === 'tql-three-labels' && mode === 'stale';
        const fullPass = c.keys.reduce((sum,key)=>sum+(sizes[key] ?? 0),0) > issueTotal * fullPassShare
          ? heapBlocks * fullPassOverhead : 0;
        const limit = lost ? Math.floor(Math.max((base ?? Infinity) * lostTolerance,fullPass))
          : unanalyzedTriple ? base! : Math.min(base ?? Infinity, 8_000 + 1_500 * (c.keys.length - 1));
        if (used > limit)
          failures.push(mode+' '+c.name+' '+used+' buffers (limit '+limit+', base '+base+')');
        const comparable = {...value, backlog:sorted(value.backlog)};
        if (lost) {
          if (c.name === 'tiny-project' && Object.keys(details).some(key => /^(issues|query_document_issue_rows):Seq Scan$/.test(key)))
            failures.push(mode+' small overview scanned the full issue relation');
          const history = nodes(plan).filter(node => node['Actual Loops'] &&
            (node['Relation Name'] === 'board_sprint_history' || node['Index Name'] === 'board_sprint_history_open' ||
              node['Index Name'] === 'board_open_subtasks_by_sprint_project'));
          if (!history.some(node => node['Index Name'] === 'board_open_subtasks_by_sprint_project' &&
            node['Index Cond']?.includes('sprint_id')) || history.some(node => node['Node Type'] === 'Seq Scan' ||
            node['Index Name'] === 'board_sprint_history_open' && !node['Index Cond']))
            failures.push(mode+' '+c.name+' history was not read by sprint key');
          if (c.name==='tiny-control') tiny={blocks:used,value:comparable};
          else if (c.name.startsWith('tiny-') && c.name!=='tiny-project')
            assert.deepEqual(comparable,tiny!.value,mode+' '+c.name+' changed the small overview');
          if (c.name==='tiny-other-sprints-completed') {
            await pool.query("UPDATE board_sprints SET status='active',completed_at=NULL WHERE id=ANY($1::uuid[])",[closed]);
            closed.length=0;
          }
          continue;
        }
        if (Object.keys(details).some(key=>key.endsWith(':Seq Scan')))
          failures.push(mode+' '+c.name+' scanned a large relation: '+JSON.stringify(details));
        if ((details['issues:issues_kanban_column_rank_page']?.loops??0)>1)
          failures.push(mode+' '+c.name+' used the rank index for issue lookups');
        const history = Object.entries(details).filter(([key]) =>
          key.startsWith('board_sprint_history:') || /^index:board_(.*sprint|open_subtasks)/.test(key) &&
          !key.startsWith('index:board_sprints_active'),
        );
        const historyLimit = c.keys.length === 1 && c.keys[0] === 'WAH' ? 0 : 2_000;
        if (!history.some(([key]) => key.endsWith(':board_open_subtasks_by_sprint_project')) ||
            history.some(([, scan]) => scan.rows > historyLimit))
          failures.push(mode+' '+c.name+' history probes exceeded the scoped index: '+JSON.stringify(history));
        // Only the open subtask entries of active sprints are read, not those of planned or other sprints.
        const {rows:[open]}=await pool.query<{active:number}>(`
          SELECT count(*)::int AS active FROM board_sprint_history h
          JOIN board_sprints s ON s.id=h.sprint_id AND s.status='active' AND s.deleted_at IS NULL
          WHERE h.left_at IS NULL AND h.overview_project_id IN (SELECT id FROM projects WHERE key=ANY($1::text[]))`,[c.keys]);
        if (history.some(([, scan]) => scan.rows > open!.active + 10))
          failures.push(mode+' '+c.name+' read subtask entries of inactive sprints: '+open!.active+' active, '+JSON.stringify(history));
        const buckets = Object.entries(details).filter(([key]) => key.startsWith('board_issue_counts:'))
          .reduce((sum, [, scan]) => sum + scan.rows, 0);
        const issueReads = Object.entries(details).filter(([key]) =>
          key.startsWith('issues:') || key.startsWith('query_document_issue_rows:'),
        ).reduce((sum, [, scan]) => sum + scan.rows, 0);
        if (buckets === 0 || issueReads > 2_000)
          failures.push(mode+' '+c.name+' counted from raw issues: '+issueReads+' rows, '+buckets+' buckets');
        if (c.name === 'project-50k') smallerBuckets = buckets;
        if (c.name === 'project-150k' && buckets > smallerBuckets * 1.25)
          failures.push(mode+' buckets grew with project size: '+smallerBuckets+' → '+buckets);
        // Closing and reopening the other sprints leaves the same row versions in board_sprints: the closed state
        // is compared with the control read right after reopening, the added sprints with the control before them.
        // Probing each of the 500 added sprints costs about 680 buffers. The larger sprint table alone adds up to 44.
        const compare = (other: {blocks:number; name:string}) => {
          if (Math.abs(other.blocks-used)>60)
            failures.push(mode+' '+other.name+' differs from its control by '+Math.abs(other.blocks-used)+' buffers');
        };
        if (c.name==='tiny-control') {
          if (closedRead) compare(closedRead);
          closedRead=undefined;
          tiny={blocks:used,value:comparable};
        }
        if (c.name==='tiny-other-sprints-completed' || c.name==='tiny-with-500-unrelated-planned') {
          assert.deepEqual(comparable,tiny!.value,mode+' '+c.name+' changed the small overview');
          if (c.name==='tiny-with-500-unrelated-planned') compare({blocks:tiny!.blocks,name:c.name});
          else {
            closedRead={blocks:used,name:c.name};
            await pool.query("UPDATE board_sprints SET status='active',completed_at=NULL WHERE id=ANY($1::uuid[])",[closed]);
            closed.length=0;
          }
        }
      }
    } finally {
      if (closed.length) await pool.query("UPDATE board_sprints SET status='active',completed_at=NULL WHERE id=ANY($1::uuid[])",[closed]);
      if (planned.length) await pool.query('DELETE FROM board_sprints WHERE id=ANY($1::uuid[])',[planned]);
      for (const rule of rules) await pool.query("UPDATE permission_rules SET principals=$2 WHERE scheme_id=$1 AND action='issue.view'",
        [rule.scheme_id,rule.principals]);
    }
  };
  await measure('stale');
  await pool.query('ANALYZE issues, query_document_issue_rows, board_sprint_history, board_sprints');
  if ((await pool.query(hasCounts)).rowCount) await pool.query('ANALYZE board_issue_counts');
  await measure('fresh');
  assert.deepEqual(failures,[],'overview work exceeded its buffer or index bounds');
}
