import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {settleBackfills} from '../src/core/backfills';
import {isolateBackfillReadiness} from '../src/core/backfill-readiness';
import {migrate} from '../src/migrate';
import '../src/generated/features';
import {liveRestrictedComments} from '../src/modules/query/comment-search';
import {textPredicate} from '../src/modules/query/fulltext';

test('upgrades seeded comments while leaving existing-row work to the background',async () => {
  isolateBackfillReadiness();
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const control = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname = '/'+name;
  const db = new Pool({connectionString:url.toString()});
  const snapshot = async () => {
    const comments = await db.query('SELECT id,issue_id,author_id,body,body_doc,body_version,created_at,edited_at FROM issue_comments ORDER BY id');
    const history = await db.query('SELECT id,issue_id,actor_id,field,old_value,new_value FROM issue_history ORDER BY id');
    const search = await db.query('SELECT source_id,issue_id,terms FROM query_documents WHERE is_comment ORDER BY source_id');
    return {comments:comments.rows,history:history.rows,search:search.rows};
  };
  try {
    await control.query('CREATE DATABASE '+name);
    await migrate(db,'2300');
    await promisify(execFile)('pnpm',['run','seed'],{cwd:join(__dirname,'..'),timeout:30_000,env:{...process.env,
      DATABASE_URL:url.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'}});
    await db.query(`WITH issue AS (
      INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Проверка уведомлений версии 4.8',t.id,s.id,r.id,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'
      RETURNING id,author_id
    ), comment AS (
      INSERT INTO issue_comments(issue_id,author_id,body,edited_at,body_version)
      SELECT id,author_id,'Обновили описание кассового отчёта.',now(),2 FROM issue RETURNING id,issue_id,author_id,body
    ) INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      SELECT issue_id,author_id,'commentBody.'||id,to_jsonb('Уточнить описание.'::text),to_jsonb(body) FROM comment`);
    const before = await snapshot();
    assert.equal(before.comments.length,1);
    assert.equal(before.history.length,1);
    assert.equal(before.search.length,1);

    await db.query(`
      WITH readers AS (
        INSERT INTO users(email,name,password_hash)
        SELECT 'restricted-comment-reader-'||n||'@taskcup.test','Читатель '||n,'unused' FROM generate_series(1,1001) n
        RETURNING id
      ), states AS (
        INSERT INTO notification_state(user_id) SELECT id FROM readers RETURNING user_id
      ), notices AS (
        INSERT INTO notifications(user_id,issue_id,actor_id,first_event_at,last_event_at,read_at)
        SELECT s.user_id,c.issue_id,c.author_id,'2026-11-23 09:00Z','2026-11-23 09:00Z','2026-11-23 10:00Z'
        FROM states s CROSS JOIN issue_comments c RETURNING id,user_id
      ), event AS (
        INSERT INTO notification_events(id,delivered_at)
        VALUES ('40000000-0000-4000-8000-000000000001','2026-11-23 09:30Z') RETURNING id
      )
      INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
      SELECT e.id,n.user_id,n.id,'2026-11-23 09:00Z',1,
        jsonb_build_array(jsonb_build_object('kind','commented','commentId',c.id))
      FROM event e CROSS JOIN notices n CROSS JOIN issue_comments c`);
    await migrate(db,'2321');
    const addRestrictedComment = async (body: string) => {
      const {rows:[comment]} = await db.query<{id:string;oldProject:string;currentProject:string}>(`
        WITH previous AS (SELECT i.id,i.project_id,c.author_id,p.id AS source_project
          FROM issue_comments c JOIN issues i ON i.id=c.issue_id JOIN projects p ON p.id<>i.project_id
          WHERE c.id=$2 LIMIT 1),
        restricted AS (
          INSERT INTO issue_comments(issue_id,author_id,body,visibility_kind,visibility_project_id)
          SELECT id,author_id,$1,'internal',source_project FROM previous RETURNING id
        ) SELECT restricted.id,source_project AS "oldProject",project_id AS "currentProject" FROM restricted CROSS JOIN previous`,
      [body,before.comments[0]!.id]);
      assert.ok(comment);
      return comment;
    };
    const original = await addRestrictedComment('Закрытый каскадный термостат');
    await migrate(db,'2323');
    const {rows:[audienceConstraint]} = await db.query<{convalidated:boolean}>(
      "SELECT convalidated FROM pg_constraint WHERE conrelid='issue_comments'::regclass AND conname='issue_comment_audience'");
    assert.equal(audienceConstraint?.convalidated,false,'migration must leave the audience check for the background finalizer');
    const legacy = await addRestrictedComment('Внутренняя заметка перед переносом');
    const projectedProject = async () => (await db.query<{project:string}>(
      'SELECT visibility_project_id AS project FROM query_documents WHERE is_comment AND source_id=$1',[legacy.id])).rows[0]!.project;
    assert.equal(await projectedProject(),legacy.oldProject);
    const withLegacy = await snapshot();
    await migrate(db);
    assert.deepEqual(await snapshot(),withLegacy);
    assert.equal(await projectedProject(),legacy.oldProject);
    const projection = await db.query<{visibility_kind:string}>(
      'SELECT visibility_kind FROM query_documents WHERE is_comment AND source_id=$1',[original.id]);
    assert.equal(projection.rows[0]!.visibility_kind,'public','test requires a stale public projection of a restricted comment');
    const queryHits = async () => {
      const predicate = textPredicate('comment','$1',false,true,'person.id');
      const {rows} = await db.query<{email:string}>(`SELECT person.email FROM users person
        WHERE person.email IN ('maria@taskcup.test','vera@taskcup.test')
          AND EXISTS (SELECT FROM issues i WHERE ${predicate}) ORDER BY person.email`,['термостат']);
      return rows.map(({email}) => email);
    };
    assert.deepEqual(await queryHits(),['maria@taskcup.test']);
    const {rows:[restrictedCount]} = await db.query<{count: number}>(
      'SELECT count(*)::int AS count FROM (' + liveRestrictedComments + ') restricted');
    assert.equal(restrictedCount?.count,2);
    await db.query('UPDATE issues SET number=9 WHERE id=$1',[before.comments[0]!.issue_id]);

    const deliveryState = async () => (await db.query(`
      SELECT count(*)::int AS total,count(h.delivered_at)::int AS delivered,count(n.last_read_at)::int AS read,
        count(*) FILTER (WHERE n.has_comment_changes)::int AS comment,
        bool_and(h.delivered_at=e.delivered_at AND n.last_read_at=n.read_at) AS timestamps
      FROM notification_changes h JOIN notification_events e ON e.id=h.event_id JOIN notifications n ON n.id=h.notification_id`)).rows[0];
    assert.deepEqual(await deliveryState(),{total:1001,delivered:0,read:0,comment:0,timestamps:null});
    await db.query(`
      CREATE TABLE test_delivery_portions (writer xid8 NOT NULL);
      CREATE FUNCTION test_delivery_batch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO test_delivery_portions VALUES (pg_current_xact_id()); RETURN NEW; END $$;
      CREATE TRIGGER test_delivery_batch AFTER UPDATE ON notification_changes FOR EACH ROW EXECUTE FUNCTION test_delivery_batch();
    `);
    await settleBackfills(db);
    assert.deepEqual(await queryHits(),['maria@taskcup.test']);
    assert.deepEqual(await deliveryState(),{total:1001,delivered:1001,read:1001,comment:1001,timestamps:true});
    const {rows:batchSizes} = await db.query('SELECT count(*)::int AS rows FROM test_delivery_portions GROUP BY writer ORDER BY rows');
    assert.deepEqual(batchSizes,[{rows:1},{rows:500},{rows:500}]);
    assert.deepEqual((await db.query('SELECT number FROM query_document_issue_rows WHERE id=$1',[before.comments[0]!.issue_id])).rows,[{number:9}]);
    const {rows:[valid]} = await db.query<{audience:boolean;reaction:boolean;delivered:boolean}>(`
      SELECT (SELECT convalidated FROM pg_constraint WHERE conrelid='issue_comments'::regclass
                AND conname='issue_comment_audience') AS audience,
             (SELECT convalidated FROM pg_constraint WHERE conrelid='issue_comment_reactions'::regclass
                AND conname='issue_comment_reactions_reaction_check') AS reaction,
             (SELECT attnotnull FROM pg_attribute WHERE attrelid='notification_changes'::regclass
                AND attname='delivered_at') AS delivered`);
    assert.deepEqual(valid,{audience:true,reaction:true,delivered:true});
    assert.equal(await projectedProject(),legacy.currentProject);
    const {rows} = await db.query(`SELECT c.visibility_kind,c.visibility_target,c.pinned_at,
      d.visibility_kind AS document_visibility,'public:'=ANY(comment_subjects(u.id,i.project_id)) AS visible
      FROM issue_comments c JOIN query_documents d ON d.source_id=c.id AND d.is_comment
      JOIN issues i ON i.id=c.issue_id CROSS JOIN users u WHERE u.email='vera@taskcup.test' AND c.id=$1`,[before.comments[0]!.id]);
    assert.deepEqual(rows,[{visibility_kind:'public',visibility_target:null,pinned_at:null,document_visibility:'public',visible:true}]);
  } finally {
    await db.end();
    await control.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await control.end();
  }
});
