import { randomUUID } from 'node:crypto';
import type { issueFixture } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
export const token = (id: string) => '@[' + id + ']';

// People an author using legacy Markdown could reference by ID without any check.
export async function mentionedPeople(f: Fixture) {
  const disabled = await f.user('Проектный Аудитор (уволен)');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, disabled.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [disabled.id]);
  const {rows: [service]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Робот выгрузки 1С',$1,true) RETURNING id", [randomUUID() + '@bots.example.test']);
  const hidden = [f.outsider.id, disabled.id, service!.id, randomUUID()];
  return {disabled, service: service!.id, hidden, all: [f.member.id, ...hidden]};
}

export const markdownWithUncheckedMentions = (ids: readonly string[]) =>
  'Приёмка на складе Подольск: ответственный ' + token(ids[0]!) + ', в копии ' + ids.slice(1).map(token).join(', ') + '.';
