import assert from 'node:assert/strict';
import {test} from 'node:test';
import {unapprovedAddresses} from './fixture-addresses.mjs';

test('fixture address checks catch public mailboxes, tenant URLs and standalone domains', () => {
  const fixture = [
    'Message-ID: <thread@mx.unapproved-company.net>',
    'https://tenant.zendesk.com/api/v2/tickets/1',
    'mailto:member@gmail.com',
    'wss://unapproved-company.dev/socket',
    'const domain = "company.co.uk";',
    'const domain = "company.xyz";',
    'const hostname = "company.zip";',
    'const uri = "https://пример.орг/fixture";',
    'https://api.github.com.unapproved-company.com',
  ].join('\n');
  assert.deepEqual(unapprovedAddresses(fixture).map(({host, line}) => [host, line]), [
    ['mx.unapproved-company.net', 1], ['tenant.zendesk.com', 2], ['gmail.com', 3],
    ['unapproved-company.dev', 4], ['company.co.uk', 5], ['company.xyz', 6],
    ['company.zip', 7], ['xn--e1afmkfd.xn--c1avg', 8],
    ['api.github.com.unapproved-company.com', 9],
  ]);
});

test('fixture address checks accept reserved names, local fixtures and exact provider endpoints', () => {
  assert.deepEqual(unapprovedAddresses([
    'tester@sub.example.com', 'tester@team.example', 'https://directory.test:443/root',
    'https://api.github.com/repos/example/example', 'http://localhost:3000',
    'postgresql://taskcup:test@test-db/taskcup_test', 'https://api.github.com:443',
  ].join('\n')), []);
  assert.deepEqual(unapprovedAddresses('admin@api.github.com').map(({host}) => host), ['api.github.com']);
});

test('provider exceptions recognize only their fixture syntax', () => {
  const gmail = `const email = \`\${'a'.repeat(65)}@gmail.com\`; const other = 'person@gmail.com';`;
  assert.deepEqual(unapprovedAddresses(gmail, 'apps/api/test/sso-oidc-social.unit.test.ts').map(({host}) => host), ['gmail.com']);
  const teams = "const id = '19:demo@thread.tacv2'; const email = 'demo@thread.tacv2';";
  assert.deepEqual(unapprovedAddresses(teams, 'apps/api/test/chat-teams.api.test.ts').map(({host}) => host), ['thread.tacv2']);
});
