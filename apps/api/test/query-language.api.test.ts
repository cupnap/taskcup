import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {AccessService, ApiError} from '../src/core';
import {visibleIssues} from '../src/modules/issues';
import {compileTql} from '../src/modules/query/compiler';
import {allowViewerAssignment, issueFixture, response} from './issues-fixture';

test('TQL predicates, history, precedence, NULL ordering and functions select the expected issues', async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const actor = {id:f.member.id, sessionId:'',sysadmin:false};
  const scope = visibleIssues(f.app.get(AccessService),actor);
  const titles = ['Сбой сканера','Доставка в Казань','Разбор акта'];
  const items: Issue[] = [];
  for (const [index,title] of titles.entries()) items.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title, ...(index === 1 ? {} : {assigneeId:f.member.id,dueDate:'2026-12-' + (20-index),labels:['склад «Юг»']}),
  }),201));
  await response(await f.request(f.admin,'/issues/' + items[2]!.key,'PATCH',{assigneeId:f.viewer.id}),200);
  const examples: [string,number[]][] = [
    ['project = SHIP AND labels IN ("склад «Юг»") ORDER BY due DESC',[0,2]],
    ['assignee != currentUser()',[2]], ['assignee IS EMPTY',[1]],
    ['assignee WAS currentUser() AND assignee CHANGED AFTER -7d',[2]],
    ['NOT (assignee IS EMPTY OR assignee = currentUser())',[2]],
    ['project = OTHER OR status = "К выполнению" AND assignee IS EMPTY',[1]],
    ['created >= startOfMonth() AND created <= endOfMonth() ORDER BY due ASC',[2,0,1]],
    ['statusCategory NOT IN (todo, done)',[]],
  ];
  for (const [q,expected] of examples) {
    const plan = compileTql(q,scope,actor.id);
    const order = plan.order.map(o => '"' + o.column + '" ' + o.direction + ' NULLS LAST').join(',');
    const rows = await f.db.pool.query('SELECT title FROM ('+plan.sql+') hits ORDER BY '+order,plan.values);
    assert.deepEqual(rows.rows.map(r => r.title),expected.map(index => titles[index]),q);
  }

  // A current assignment and a historical assignment share the exact count,
  // even when the signed cursor excludes the first result from the next page.
  const query = new URLSearchParams({q:'assignee WAS "Ведущий Карандашей"',limit:'1'});
  type AssignmentPage = Page<{key:string}> & {count:number};
  const first = await response<AssignmentPage>(await f.request(f.member,'/query/search?'+query),200);
  assert.equal(first.count,2);
  assert.deepEqual(first.items.map(({key}) => key),[items[2]!.key]);
  assert.ok(first.nextCursor);
  query.set('cursor',first.nextCursor);
  const last = await response<AssignmentPage>(await f.request(f.member,'/query/search?'+query),200);
  assert.equal(last.count,2);
  assert.deepEqual(last.items.map(({key}) => key),[items[0]!.key]);
  assert.equal(last.nextCursor,null);
});

test('TQL errors identify line and column and enforce limits', () => {
  for (const [q,line,column] of [
    ['project = SHIP AND\n  неверное = x',2,3],['status IN ("Баг",)',1,18],
    ['created >= "2025-02-29"',1,12],['statusCategory = pending',1,18],
    ['sprint IN openSprints("лишний аргумент")',1,11],['('.repeat(40)+'project=A'+')'.repeat(40),1,33],
    ['x'.repeat(8193),1,8193],
  ] as const) {
    assert.throws(() => compileTql(q,{sql:'SELECT * FROM issues',values:[]},''),e => {
      if (!(e instanceof ApiError)) return false;
      const {error} = e.getResponse() as {error:{details:{line:number;column:number}}};
      assert.deepEqual([error.details.line,error.details.column],[line,column],q);
      return true;
    },q);
  }
});

test('quoted values always produce the same parameterized SQL', () => {
  const scope = {sql:'SELECT * FROM issues',values:[]};
  for (const clause of [
    'labels = VALUE', 'labels NOT IN (VALUE)', 'summary ~ VALUE', 'comment !~ VALUE',
    'status WAS VALUE', 'assignee IN membersOf(VALUE)', 'project = VALUE',
  ]) {
    const compile = (value:string) => compileTql(clause.replace('VALUE',()=>JSON.stringify(value)),scope,'00000000-0000-4000-8000-000000000001');
    const template = compile('образец').sql;
    for (const value of ['склад Юг','двойная " и одинарная '+String.fromCharCode(39),'/* заметка */','архив; ２０２６','путь\\накладная','-- заметка','Я'.repeat(2048)]) {
      const plan = compile(value);
      assert.equal(plan.sql,template,clause);
      assert.ok(plan.values.includes(value),clause);
    }
  }
});
