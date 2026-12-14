import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Page,PeerSyncBinding} from '@taskcup/shared';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {response} from './issues-fixture';
import {perfIssues,perfProject,seedPortion} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const key='PEERPERF';
const issueCount=200_000;
const seed=perfIssues(key,issueCount);
const siteCount=10;
const tables=['issues','peer_sync_bindings','peer_sites','permission_levels','outbox_events'];
const historicalSubscribers=[
  'plugins.operations','directory-sync.enqueue','sso.domain-notices','automation.triggers',
  'incidents.import','oauth.peer-links','webhooks.enqueue','vcs.delivery',
];
type PeerChangePage={items:{key:string}[];cursor:string|null;more:boolean};

const dataset={
  ...seed,sources:[...seed.sources,__filename],
  async build(pool:Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,['peer_sync_bindings','peer_sites','permission_levels','outbox_events']);
    await seed.build(pool);
    const project=await perfProject(pool,key);
    const {rows:[level]}=await pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Партнёрский проект под проверкой',ARRAY['role:viewer']) RETURNING id`,[project.id]);
    await pool.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number%7 IN (0,1)',[project.id,level!.id]);
    const {rows}=await pool.query<{id:string}>(`
      WITH sites AS (
        INSERT INTO peer_sites(project_id,name,provider,base_url)
        SELECT $1,'Склад № '||site,'jira-data-center','https://warehouse-'||site||'.example.test/jira'
        FROM generate_series(1,$2::int) site RETURNING id
      ) INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
        SELECT id,false,true,true,'[]','token','required' FROM sites RETURNING site_id AS id`,[project.id,siteCount]);
    const sites=rows.map(row=>row.id);
    for (let start=0;start<issueCount;start+=seedPortion) {
      await pool.query(`INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,initial,state)
        SELECT ($2::uuid[])[1+(number%$5::int)],id,
          (ARRAY['OPS','YARD','SUPPORT','RECONCILE','SHIP'])[1+(number/$5::int%5)]||'-'||(number*3+12),'latest',
          CASE number%13 WHEN 0 THEN 'remote-unavailable' WHEN 6 THEN 'pending' ELSE 'synced' END
        FROM issues WHERE project_id=$1 AND number>$3 AND number<=$4`,[project.id,sites,start,start+seedPortion,siteCount]);
      await pool.query(`
        INSERT INTO outbox_events(type,payload,created_at)
        SELECT CASE activity WHEN 2 THEN 'issue.commented' ELSE 'issue.updated' END,
          jsonb_build_object('issueId',i.id,'projectId',i.project_id,'actorId',i.author_id) ||
          CASE activity WHEN 2 THEN jsonb_build_object('commentId',gen_random_uuid())
            ELSE jsonb_build_object('fields',ARRAY['statusId','title']) END,
          statement_timestamp()-((i.number*7+activity)%43199)*interval '1 second'
        FROM issues i CROSS JOIN LATERAL generate_series(1,2+(i.number%2=0)::int) AS history(activity)
        WHERE i.project_id=$1 AND i.number>$2 AND i.number<=$3`,[project.id,start,start+seedPortion]);
    }
    // These deliveries already ran before the measured process joined the cluster.
    await pool.query(`
      INSERT INTO outbox_consumers(consumer,writer_xid,position)
      SELECT consumer,head.writer_xid,head.position FROM unnest($1::text[]) consumer
      CROSS JOIN (SELECT writer_xid,position FROM outbox_events ORDER BY writer_xid DESC,position DESC LIMIT 1) head
      ON CONFLICT(consumer) DO UPDATE SET writer_xid=excluded.writer_xid,position=excluded.position`,[historicalSubscribers]);
  },
};

for (const mode of perfStatsModes()) test('peer directory keyset p95 over 200,000 real issues and bindings ('+mode+')',async t=>{
  for (let run=1;run<=3;run++) await t.test('run '+run,async t=>{
    const {db,base,close}=await createTestServer(undefined,dataset);
    t.after(close);
    const {id,ownerId,lastNumber}=await perfProject(db.pool,key);
    assert.equal(lastNumber,issueCount);
    await analyzePerfTables(db.pool,mode,tables);
    const {rows:sites}=await db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE project_id=$1 ORDER BY name',[id]);
    const {rows:[volume]}=await db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM peer_sync_bindings');
    assert.equal(volume?.count,issueCount);
    const {rows:[changes]}=await db.pool.query<{count:number}>(`
      SELECT count(*)::int AS count FROM outbox_events WHERE type IN ('issue.updated','issue.commented')`);
    assert.equal(changes?.count,500_000);
    const token=randomBytes(32).toString('hex');
    await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [ownerId,tokenHash(token)]);
    const headers={cookie:sessionCookie+'='+token};
    for (const search of ['', 'ship']) {
      const samples:number[]=[];
      const pages=new Map<string,Page<PeerSyncBinding>>();
      for (let index=0;index<110;index++) {
        if (index%40===0) pages.clear();
        const site=sites[index%sites.length]!.id;
        const path=base+'/projects/'+id+'/peer-sites/'+site+'/sync/issues';
        const previous=pages.get(site);
        const query=new URLSearchParams({limit:'50'});
        if (search) query.set('q',search);
        if (previous?.nextCursor) query.set('cursor',previous.nextCursor);
        const started=performance.now();
        const page=await response<Page<PeerSyncBinding>>(await fetch(path+'?'+query,{headers}),200);
        assert.equal(page.items.length,50);
        assert.ok(page.nextCursor);
        assert.ok(page.items.every(item=>Number(item.issueKey.split('-').at(-1))%7>1));
        if (search) assert.ok(page.items.every(item=>item.remoteKey?.toLowerCase().includes(search)));
        if (previous) assert.ok(!page.items.some(item=>item.id===previous.items[49]?.id));
        pages.set(site,page);
        if (index>=10) samples.push(performance.now()-started);
      }
      samples.sort((left,right)=>left-right);
      const p95=samples[94]!;
      t.diagnostic(mode+' run '+run+' · '+(search?'search':'list')+' · 200,000 bindings · 100 keyset samples · p95 '+p95.toFixed(2)+' ms');
      assert.ok(p95<300,'Peer binding list and search must respond below 300 ms p95');
    }
    const feedSamples:number[]=[];
    let feedCursor:string|null=null;
    for (let index=0;index<60;index++) {
      const request:string=base+'/peer-sync/changes'+(feedCursor?'?cursor='+encodeURIComponent(feedCursor):'');
      const started=performance.now();
      const page:PeerChangePage=await response<PeerChangePage>(await fetch(request,{headers}),200);
      if (index>=10) feedSamples.push(performance.now()-started);
      assert.ok(page.more && page.cursor && page.cursor!==feedCursor);
      assert.ok(page.items.length>0&&page.items.every(item=>Number(item.key.split('-').at(-1))%7>1));
      feedCursor=page.cursor;
    }
    const feedP95=feedSamples.sort((left,right)=>left-right)[47]!;
    t.diagnostic(mode+' run '+run+' · 500,000 peer change events · 50 keyset samples · p95 '+feedP95.toFixed(2)+' ms');
    assert.ok(feedP95<300,'Peer change pages must respond below 300 ms p95');
  });
});
