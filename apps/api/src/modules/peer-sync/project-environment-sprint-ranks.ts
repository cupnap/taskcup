import type {Transaction} from '../../core';
import {BoardRanks,spacedRanks} from '../boards';
import type {EnvironmentDestination} from './project-environment-write';
import type {EnvironmentIssue} from './project-environment';
import {reportProblems} from './project-reports';

type Position={id:string;remote:string;key:string|null;before:string|null;upper:string|null;lower:string|null};
const maximum=1n<<96n;
const step=1n<<32n;
const asNumber=(value:string)=>BigInt('0x'+value);

async function assignRanks(tx:Transaction,target:EnvironmentDestination,rows:Position[]) {
  const values:{id:string;key:string;rank:string}[]=[];
  const groups=new Map<string|null,Position[]>();
  for (const row of rows) {
    const group=groups.get(row.before);
    if (group) group.push(row); else groups.set(row.before,[row]);
  }
  let crowded=false;
  for (const group of groups.values()) {
    const row=group[0]!;
    let low=row.lower?asNumber(row.lower):0n,high=row.upper?asNumber(row.upper):maximum;
    const space=BigInt(group.length+1)*step;
    if (!row.upper && high-low>space) high=low+space;
    if (row.upper && !row.lower && high-low>space) low=high-space;
    const ranks=spacedRanks(low,high,group.length);
    if (!ranks) {crowded=true;break;}
    group.forEach((item,index)=>values.push({id:item.id,key:item.key!,rank:ranks[index]!}));
  }
  const ranks=new BoardRanks();
  if (crowded) {
    // When the native rebalance changes the physical bounds, resolve every
    // remaining placement against the new ranks. Preserve divergent receipts.
    for (const [before,group] of groups) for (const item of group) {
      const result=await ranks.move(tx,target.projectId,[item.id],before?{beforeId:before}:{});
      if (result.priorRanks.length) await tx.client.query(`UPDATE peer_project_rank_positions r SET local_rank=i.board_rank
        FROM jsonb_to_recordset($2::jsonb) old(id uuid,rank text) JOIN issues i ON i.id=old.id
        WHERE r.issue_id=i.id AND r.site_id=$1 AND r.local_rank=old.rank`,[target.siteId,JSON.stringify(result.priorRanks)]);
    }
  } else {
    await tx.client.query('SET CONSTRAINTS issues_board_rank_unique DEFERRED');
    await ranks.setOverrides(tx,target.projectId,values.map(x=>x.id),values.map(x=>x.rank));
    await tx.client.query('SET CONSTRAINTS issues_board_rank_unique IMMEDIATE');
  }
  await tx.client.query(`INSERT INTO peer_project_rank_positions(site_id,issue_id,source_rank,local_rank)
    SELECT $1,x.id,x.key,i.board_rank FROM jsonb_to_recordset($2::jsonb) x(id uuid,key text)
    CROSS JOIN LATERAL (SELECT board_rank FROM issues WHERE id=x.id LIMIT 1) i
    ON CONFLICT(site_id,issue_id) DO UPDATE SET source_rank=excluded.source_rank,local_rank=excluded.local_rank`,
    [target.siteId,JSON.stringify(rows)]);
}

export async function writeSprintRanks(tx:Transaction,target:EnvironmentDestination,issues:EnvironmentIssue[]) {
  const input=issues.flatMap(({issueId,issue})=>issue.environment?.rank===undefined?[]:[
    {id:issueId,remote:issue.id,key:issue.environment.rank},
  ]);
  if (!input.length) return;
  await tx.client.query('SELECT FROM issue_counters WHERE project_id=$1 FOR UPDATE',[target.projectId]);
  const {rows}=await tx.client.query<{id:string;remote:string;key:string|null;conflict:boolean}>(`
    SELECT x.*,CASE WHEN r.issue_id IS NULL THEN i.board_rank_override IS NOT NULL ELSE i.board_rank<>r.local_rank END AS conflict
    FROM jsonb_to_recordset($2::jsonb) x(id uuid,key text,remote text)
    CROSS JOIN LATERAL (SELECT i.board_rank,i.board_rank_override FROM issues i WHERE i.id=x.id LIMIT 1) i
    LEFT JOIN LATERAL (SELECT r.issue_id,r.source_rank,r.local_rank FROM peer_project_rank_positions r
      WHERE r.site_id=$1 AND r.issue_id=x.id LIMIT 1) r ON true
    WHERE r.source_rank IS DISTINCT FROM x.key ORDER BY x.key COLLATE "C",x.id`,[target.siteId,JSON.stringify(input)]);
  await reportProblems(tx,target.siteId,rows.filter(r=>r.conflict).map(r=>({id:r.remote,reason:'conflict'})));
  const changes=rows.filter(r=>!r.conflict),cleared=changes.filter(r=>r.key===null).map(r=>r.id);
  if (cleared.length) {
    await new BoardRanks().setOverrides(tx,target.projectId,cleared,cleared.map(()=>null));
    await tx.client.query('DELETE FROM peer_project_rank_positions WHERE site_id=$1 AND issue_id=ANY($2)',[target.siteId,cleared]);
  }
  const moving=changes.filter(r=>r.key!==null);
  if (!moving.length) return;
  const ids=moving.map(r=>r.id);
  const {rows:positions}=await tx.client.query<Position>(`WITH input AS MATERIALIZED (
    SELECT * FROM jsonb_to_recordset($3::jsonb) x(id uuid,key text,remote text)
  ) SELECT x.*,anchor.id AS before,anchor.rank AS upper,lower.rank AS lower FROM input x
    LEFT JOIN LATERAL (
      SELECT i.id,i.board_rank AS rank FROM peer_project_rank_positions p
      CROSS JOIN LATERAL (SELECT id,board_rank FROM issues WHERE id=p.issue_id AND project_id=$2 AND board_rank IS NOT NULL LIMIT 1) i
      WHERE p.site_id=$1 AND (p.source_rank,p.issue_id)>(x.key COLLATE "C",x.id) AND p.issue_id<>ALL($4::uuid[])
      ORDER BY p.source_rank,p.issue_id LIMIT 1
    ) anchor ON true
    LEFT JOIN LATERAL (
      SELECT board_rank AS rank FROM issues WHERE project_id=$2 AND board_rank<coalesce(anchor.rank,'z')
        AND board_rank IS NOT NULL AND id<>ALL($4::uuid[]) ORDER BY board_rank DESC LIMIT 1
    ) lower ON true ORDER BY x.key COLLATE "C",x.id`,[target.siteId,target.projectId,JSON.stringify(moving),ids]);
  await assignRanks(tx,target,positions);
}
