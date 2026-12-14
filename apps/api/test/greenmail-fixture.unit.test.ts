import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createGreenmailAccount, type GreenmailAccount} from './fixtures/greenmail';

test('GreenMail mailbox creation recovers when its successful POST loses the response', async t => {
  const posts: GreenmailAccount[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json([{email: posts[0]!.email, login: posts[0]!.login}]);
    assert.ok(typeof init.body === 'string');
    posts.push(JSON.parse(init.body) as GreenmailAccount);
    if (posts.length === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return new Response(null, {status: 409});
  });
  const account = await createGreenmailAccount('recovered-warehouse@taskcup.test');
  assert.deepEqual(posts, [account, account]);
});

test('GreenMail mailbox creation fails when the conflicting account does not match', async t => {
  const request = t.mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(null, {status: 409});
    return Response.json([{email: 'warehouse@taskcup.test', login: 'other-login'}]);
  });
  await assert.rejects(createGreenmailAccount('warehouse@taskcup.test'), /did not create the test mailbox/);
  assert.equal(request.mock.callCount(), 2);
});
