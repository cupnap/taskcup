import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issuedApiTokenSchema, type AppLocale} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

const requestBody = {name: 'Каталог операторов терминала № 13', scopes: ['directory:admin']};

test('directory token errors localize the permissions to manage user access or administer the product', async t => {
  const f = await issueFixture(t);
  const expected = {
    de: /den Benutzerzugriff oder das Produkt zu verwalten/,
    ja: /ユーザーのアクセス権を管理する権限か、製品を管理する権限/,
    tr: /kullanıcı erişimini yönetme veya ürünü yönetme yetkisi/,
  } satisfies Partial<Record<AppLocale, RegExp>>;
  for (const [language, permission] of Object.entries(expected)) {
    await t.test(language, async () => {
      await response(await f.request(f.member, '/profile', 'PATCH', {
        name: 'Пользователь доступа к терминалу', language, theme: 'dark',
      }), 200);
      const {error} = await response<{error: {code: string; message: string}}>(
        await f.request(f.member, '/profile/tokens', 'POST', requestBody), 400);
      assert.equal(error.code, 'DIRECTORY_TOKEN_SCOPE_FORBIDDEN');
      assert.match(error.message, permission);
    });
  }
});

test('each delegated directory administration permission independently permits a verified personal token', async t => {
  const f = await issueFixture(t);
  const directory = '/permissions/directory';
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = (actor: IssueTestUser, body: unknown = requestBody) => f.request(actor, '/profile/tokens', 'POST', body);
  await rejected(await issue(f.member, {...requestBody, scopes: ['directory:unknown']}), 400, 'INVALID_INPUT');
  await rejected(await issue(f.member), 400, 'DIRECTORY_TOKEN_SCOPE_FORBIDDEN');
  for (const [action, actor, name] of [
    ['permission-directory.users.admin', f.member, 'Администраторы доступа к терминалу'],
    ['permission-directory.product.admin', f.viewer, 'Администраторы платформы'],
  ] as const) {
    const group = await response<{id: string}>(await f.request(f.admin, directory + '/groups', 'POST', {name}), 201);
    await response(await f.request(f.admin, directory + '/global-grants/' + action, 'PUT', {
      allUsers: false, groupIds: [group.id],
    }), 200);
    await response(await f.request(f.admin, directory + '/groups/' + group.id + '/members/' + actor.id, 'PUT'), 204);
    await rejected(await issue(actor), 403, 'ADMIN_VERIFICATION_REQUIRED');
    await f.db.pool.query("UPDATE sessions SET admin_verified_until=now()+interval '5 minutes' WHERE user_id=$1", [actor.id]);
    const token = issuedApiTokenSchema.parse(await response(await issue(actor), 201));
    assert.equal(token.ownerId, actor.id);
    assert.deepEqual(token.scopes, requestBody.scopes);
  }
});
