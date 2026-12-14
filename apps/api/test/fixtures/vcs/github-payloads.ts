export const githubWebhookDocs = 'https://docs.github.com/en/webhooks/webhook-events-and-payloads';
export const githubRestDocs = 'https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api';

export const repository = {
  id: 9999001,
  node_id: 'fixture-repository-node-id',
  name: 'Inventory-Demo',
  full_name: 'example_fixture/Inventory-Demo',
  html_url: 'https://github.com/example_fixture/Inventory-Demo',
  private: false,
  description: 'Example inventory repository.',
  default_branch: 'master',
};
export const sender = { login: 'example_fixture', id: 1, type: 'User', site_admin: false };
export const sha = '3333333333333333333333333333333333333333';

// Fields consumed by Taskcup from the documented webhook and REST payload shapes.
const actor = { name: 'Example Maintainer', email: 'maintainer@example.test', username: 'example_fixture' };
const commit = {
  id: sha,
  tree_id: '4444444444444444444444444444444444444444',
  distinct: true,
  message: 'SHIP-1 Исправить окно доставки',
  timestamp: '2011-01-26T20:01:12+01:00',
  url: repository.html_url+'/commit/'+sha,
  author: actor,
  committer: actor,
  added: ['README'],
  removed: [],
  modified: [],
};
export const push = {
  ref: 'refs/heads/feature/SHIP-1-delivery',
  before: '0'.repeat(40),
  after: sha,
  base_ref: null,
  created: true,
  deleted: false,
  forced: false,
  compare: repository.html_url+'/compare/000000000000...'+sha,
  commits: [commit],
  head_commit: commit,
  repository,
  pusher: { name: actor.username, email: actor.email },
  sender,
};
export const branch = {
  ref: 'feature/SHIP-1-route',
  ref_type: 'branch',
  master_branch: 'master',
  description: null,
  pusher_type: 'user',
  repository,
  sender,
};
export const pull = {
  id: 1,
  number: 1347,
  html_url: repository.html_url+'/pull/1347',
  title: 'SHIP-1 Validate dispatch dates',
  body: 'Reject dispatch dates before the order date.',
  state: 'open',
  draft: false,
  user: sender,
  requested_reviewers: [{ login: 'example_reviewer', id: 2 }],
  requested_teams: [{ name: 'Review Team', id: 1 }],
  head: { label: 'example_fixture:new-topic', ref: 'new-topic', sha },
  updated_at: '2011-01-26T19:02:12Z',
  closed_at: null,
  merged_at: null,
};
export const pullWebhook = {
  action: 'opened',
  number: pull.number,
  pull_request: { ...pull, merged: false },
  repository,
  sender,
};
