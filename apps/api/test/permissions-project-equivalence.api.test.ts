import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import test from 'node:test';
import {actions, actionRules, type Actor} from '@taskcup/shared';
import type {Pool} from 'pg';
import {AccessService} from '../src/core';
import {issueFixture, response} from './issues-fixture';

const grantActions = actions.filter(action => actionRules[action].scope !== 'global');
const focalActions = ['project.view','issue.view','project.restore','board.view','report.view','issue.edit'] as const;

async function randomSchemes(pool: Pool, people: Record<string,string>, project: string) {
  const members = Object.values(people);
  const {rows:[groups]} = await pool.query<{groups:string[]}>(`
    WITH new_groups AS (INSERT INTO permission_groups(name) SELECT 'Группа '||n FROM generate_series(1,3) n RETURNING id,name)
    SELECT array_agg(id ORDER BY name) AS groups FROM new_groups`);
  const groupIds = groups!.groups;
  await pool.query('INSERT INTO permission_group_members VALUES($1,$2),($3,$4)',
    [groupIds[0],people.sparse,groupIds[2],people.service]);
  await pool.query('INSERT INTO directory_sync_group_edges VALUES($1,$2)', [groupIds[1],groupIds[0]]);
  await pool.query('INSERT INTO policy_guests VALUES($1,$2)', [people.guest,project]);
  await pool.query('UPDATE policy_settings SET anonymous=true');
  const principals = ['authenticated','anyone','author','assignee','role:admin','role:member','role:viewer','sysadmin',
    ...members.map(id => 'user:'+id), ...groupIds.map(id => 'group:'+id)];
  await pool.query(`INSERT INTO permission_schemes(name)
    SELECT 'Схема доступа '||n FROM generate_series(1,16) n`);
  for (const table of ['permission_rules','permission_extension_rules']) {
    await pool.query(`INSERT INTO ${table}(scheme_id,action,principals)
      SELECT s.id,a,ARRAY(SELECT p FROM unnest($2::text[]) WITH ORDINALITY AS pool(p,ordinal)
        WHERE right(s.name,1)<>'4'
          AND hashtextextended(s.name||a||ordinal,716)%11 IN (0,1))
      FROM permission_schemes s CROSS JOIN unnest($1::text[]) a
      WHERE s.name LIKE 'Схема доступа %'
        AND (EXISTS (SELECT FROM permission_extension_actions e WHERE e.action=a))=$3
      ON CONFLICT(scheme_id,action) DO UPDATE SET principals=excluded.principals`,
    [grantActions,principals,table === 'permission_extension_rules']);
  }
  await pool.query(`UPDATE permission_rules r SET principals=fixture.principals
    FROM permission_schemes s, (VALUES
      (8,'project.view',ARRAY['anyone']),
      (8,'issue.view',ARRAY['anyone']),
      (6,'issue.view',ARRAY['author','assignee']),
      (9,'issue.view',ARRAY['group:'||$1::uuid]),
      (11,'issue.view',ARRAY['user:'||$2::uuid]),
      (12,'issue.view',ARRAY['sysadmin'])
    ) fixture(scheme,action,principals)
    WHERE r.scheme_id=s.id AND r.action=fixture.action AND s.name='Схема доступа '||fixture.scheme`,
  [groupIds[1],people.sparse]);
  await pool.query(`INSERT INTO projects(key,name,lead_id,permission_scheme_id,management,access_mode,archived,trashed_at)
    SELECT 'EQ'||n,'Региональный отдел '||n,$1,s.id,CASE WHEN n%4=0 THEN 'company' ELSE 'team' END,
      CASE n%4 WHEN 1 THEN 'open' WHEN 2 THEN 'limited' ELSE 'private' END,n%5=0,
      CASE WHEN n%7=0 THEN now() END
    FROM generate_series(1,32) n JOIN permission_schemes s ON s.name='Схема доступа '|| (1+(n-1)%16)`, [people.admin]);
  await pool.query(`INSERT INTO project_members
    SELECT p.id,u,CASE WHEN i%2=0 THEN 'viewer' ELSE 'member' END
    FROM projects p CROSS JOIN unnest($1::uuid[]) WITH ORDINALITY AS members(u,i)
    WHERE p.key LIKE 'EQ%' AND (substring(p.key,3)::int+i)%9=0`, [members]);
  await pool.query(`INSERT INTO permission_assignments(project_id,role_id,user_id,group_id)
    SELECT p.id,'admin',NULL,g FROM projects p CROSS JOIN unnest($1::uuid[]) WITH ORDINALITY AS groups(g,i)
    WHERE p.key LIKE 'EQ%' AND (substring(p.key,3)::int+i)%8=0
    UNION ALL SELECT p.id,'member',u,NULL FROM projects p
    CROSS JOIN unnest($2::uuid[]) WITH ORDINALITY AS members(u,i)
    WHERE p.key LIKE 'EQ%' AND (substring(p.key,3)::int+i)%13=0`, [groupIds,members]);
  await pool.query(`INSERT INTO permission_levels(project_id,name,principals)
    SELECT id,'Согласование',ARRAY['role:member',$1] FROM projects WHERE key LIKE 'EQ%'`, ['group:'+groupIds[1]]);
  await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id,
      security_level_id,archived_at,deleted_at)
    SELECT p.id,n,t.id,s.id,r.id,'Проверка прав на заявку '||n,
      ($1::uuid[])[1+(n-1)%cardinality($1::uuid[])],($1::uuid[])[1+n%cardinality($1::uuid[])],
      CASE WHEN n%3=0 THEN l.id END, CASE WHEN n%7=0 THEN now() END, CASE WHEN n%8=0 THEN now() END
    FROM projects p CROSS JOIN generate_series(1,11) n JOIN issue_types t ON t.project_id=p.id AND t.position=2
    JOIN issue_statuses s ON s.project_id=p.id AND s.position=1
    JOIN issue_priorities r ON r.position=1 JOIN permission_levels l ON l.project_id=p.id
    WHERE p.key LIKE 'EQ%'`, [members]);
}

test('global project and issue grants equal anchored grants across randomized schemes', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const [service, disabled] = await Promise.all([f.user('Сервис выгрузки'), f.user('Уволенный диспетчер')]);
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await pool.query('UPDATE users SET service_account=true WHERE id=$1', [service.id]);
  await pool.query('UPDATE users SET active=false WHERE id=$1', [disabled.id]);
  await randomSchemes(pool, {sparse:f.member.id,viewer:f.viewer.id,guest:f.outsider.id,
    admin:f.admin.id,service:service.id,disabled:disabled.id}, f.main.id);
  const {rows:projects} = await pool.query<{id:string;key:string}>('SELECT id,key FROM projects ORDER BY key');
  const visitor = (await pool.query<{id:string}>('SELECT id FROM users WHERE anonymous_author')).rows[0]!;
  const bound = projects.filter(({key}) => ['SHIP','EQ2','EQ9','EQ14'].includes(key)).map(({id}) => id);
  const actor = (id: string, extra?: Partial<Actor>): Actor => ({id, sessionId:'',sysadmin:false,...extra});
  const readers = [
    actor(f.member.id), actor(f.viewer.id), actor(f.outsider.id,{guest:true}), actor(f.admin.id,{sysadmin:true}),
    actor(service.id), actor(disabled.id), actor(visitor.id,{anonymous:true}),
    actor(f.member.id,{token:{id:service.id,scopes:['read'],serviceAccount:false,oauthClientId:service.id,pluginProjectIds:bound}}),
    actor(f.member.id,{readProjectId:f.main.id}),
    actor(f.member.id,{directoryActions:['permission-directory.product.admin']}),
  ];
  const fingerprint = createHash('sha256');
  const access = f.app.get(AccessService);
  const shape = 'SELECT p.key,g.role,g.actions,g."readActions" FROM (%s) g JOIN projects p USING(id) ORDER BY p.key';
  type GrantRow = {key:string;role:string|null;actions:string[]|null;readActions:string[]|null};
  const sqlRows = async (sql:string, values:unknown[]) =>
    (await pool.query<GrantRow>(shape.replace('%s',sql),values)).rows;
  for (const [index, reader] of readers.entries()) {
    const userFingerprint = createHash('sha256');
    const chosen = grantActions.filter((action,n) => n%readers.length===index || focalActions.some(a => a===action));
    for (const action of chosen) {
      for (const intent of ['action','read'] as const) {
        const scope = access.accessibleProjects(reader,action,intent,true);
        const exact = access.accessibleProjects(reader,action,intent,false,'SELECT unnest($4::uuid[])');
        const projectsIds = projects.map(({id}) => id);
        const expected = await sqlRows(exact.sql,[...exact.values,projectsIds]);
        const actual = await sqlRows(scope.sql,scope.values);
        assert.deepEqual(actual,expected,`actor ${index}, ${action}, ${intent}`);
        if (scope.idsSql) {
          const ids = await pool.query('SELECT p.key FROM ('+scope.idsSql+') visible JOIN projects p USING(id) ORDER BY p.key',scope.values);
          assert.deepEqual(ids.rows,expected.map(row => ({key:row.key})),`actor ${index}, ${action}, ids`);
        }
        // Directory administrator augmentation aggregates ordinary grants without ORDER BY.
        const comparable = reader.directoryActions ? actual.map(row => ({
          ...row,actions:row.actions?.slice().sort() ?? null,readActions:row.readActions?.slice().sort() ?? null,
        })) : actual;
        userFingerprint.update(JSON.stringify([action,intent,comparable]));
      }
    }
    for (const includeDeleted of [false,true]) {
      const visible = access.visibleIssues(reader,includeDeleted);
      assert.ok(visible.forProject);
      const project = '$'+(visible.values.length+1)+'::uuid';
      const keys = 'SELECT p.key,v.number FROM (%s) v JOIN projects p ON p.id=v.project_id ORDER BY p.key,v.number';
      const expected = [];
      for (const row of projects) {
        const part = await pool.query(keys.replace('%s',visible.forProject(project)),[...visible.values,row.id]);
        expected.push(...part.rows);
      }
      const actual = await pool.query(keys.replace('%s',visible.sql),visible.values);
      assert.deepEqual(actual.rows,expected,`actor ${index}, include deleted ${includeDeleted}`);
      userFingerprint.update(JSON.stringify(actual.rows));
    }
    const actorDigest = userFingerprint.digest('hex');
    t.diagnostic(`PERMISSION_ACTOR ${index} ${actorDigest}`);
    fingerprint.update(actorDigest);
  }
  t.diagnostic('PERMISSION_EQUIVALENCE ' + fingerprint.digest('hex'));
});

test('the next search and project catalogue request see revoked grants', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  await response(await f.request(f.admin,f.list,'POST',{title:'Расписание выдачи груза'}),201);
  const search = async () => response<{count:number}>(await f.request(f.member,
    '/query/search?' + new URLSearchParams({q:'ORDER BY created DESC'})),200);
  const projects = async () => response<{items:{key:string}[]}>(await f.request(f.member,'/projects'),200);
  assert.equal((await search()).count,1);
  assert.deepEqual((await projects()).items.map(({key}) => key),['SHIP']);
  await pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  assert.equal((await search()).count,0);
  assert.deepEqual((await projects()).items,[]);
  const missing = await response(await f.request(f.member,'/projects/'+randomUUID()),404);
  assert.deepEqual(await response(await f.request(f.member,'/projects/'+f.main.id),404),missing);
  await response(await f.request(f.member,'/projects/мусор'),400);
  await pool.query("UPDATE permission_rules SET principals=ARRAY['user:'||$1::uuid] WHERE action IN ('project.view','issue.view')",
    [f.member.id]);
  assert.equal((await search()).count,1);
  assert.deepEqual((await projects()).items.map(({key}) => key),['SHIP']);
  await pool.query("UPDATE permission_rules SET principals='{}' WHERE action IN ('project.view','issue.view')");
  assert.equal((await search()).count,0);
  assert.deepEqual((await projects()).items,[]);
});
