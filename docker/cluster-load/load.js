import { check, fail, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

const base = __ENV.TASKCUP_BASE_URL || 'https://edge:8443';
const origin = __ENV.TASKCUP_APP_ORIGIN;
const vus = Number(__ENV.TASKCUP_LOAD_VUS || 200);
const duration = __ENV.TASKCUP_LOAD_DURATION || '5m';
const overload = __ENV.TASKCUP_LOAD_OVERLOAD === '1';
const refused = new Counter('taskcup_admission_refused');
const fixture = JSON.parse(open('/load/fixture.json'));
const paths = {
  list: '/projects/:projectId/issues',
  'search-key': '/query/search',
  'search-filtered': '/query/search',
  issue: '/issues/:issueKey',
};

export const options = {
  scenarios: { cluster: { executor: 'constant-vus', vus, duration, gracefulStop: '5s' } },
  thresholds: {
    'checks{scenario:cluster}': ['rate==1'],
    ...(overload ? { taskcup_admission_refused: ['count>0'] } : {
      'http_req_failed{scenario:cluster}': ['rate==0'],
      'http_reqs{operation:list}': [`count>=${vus}`],
      'http_reqs{operation:search-key}': [`count>=${vus}`],
      'http_reqs{operation:search-filtered}': [`count>=${vus}`],
      'http_reqs{operation:issue}': [`count>=${vus}`],
      'http_req_duration{operation:list}': ['p(95)<300'],
      'http_req_duration{operation:search-key}': ['p(95)<300'],
      'http_req_duration{operation:search-filtered}': ['p(95)<300'],
      'http_req_duration{operation:issue}': ['p(95)<100'],
    }),
  },
};

export function setup() {
  if (base !== 'https://edge:8443' || origin !== base)
    fail('The scenario requires the disposable Taskcup TLS stack');
  const durationParts = /^([1-9]\d*)([smh])$/.exec(duration);
  const seconds = durationParts && Number(durationParts[1]) * { s: 1, m: 60, h: 3600 }[durationParts[2]];
  const users = new Set(fixture.sessions);
  if (fixture.issueCount !== 200000 || users.size !== vus || fixture.sessions.length !== vus)
    fail('The fixture must have 200,000 issues and one distinct authenticated user per VU');
  if (!overload && (vus < 200 || !seconds || seconds < 300))
    fail('Cluster capacity requires ≥200 VUs for ≥300 seconds');
  for (let attempt = 0; attempt < 20; attempt++) {
    const ready = http.get(base + '/api/health', { timeout: '2s' });
    if (ready.status === 200) break;
    if (attempt === 19) fail('The two-replica fixture did not become ready through the edge');
    sleep(0.5);
  }
  console.log(`Fixture verified: ${fixture.issueCount} issues, ${users.size} users, ${vus} VUs, ${duration}, ${fixture.statsMode} statistics`);
}

function get(path, session, operation) {
  return http.get(base + '/api' + path, {
    headers: { Origin: origin, 'X-Taskcup-Request': '1' },
    cookies: { taskcup_session: { value: session, replace: true } },
    tags: { name: paths[operation], operation },
    redirects: 0,
    timeout: '10s',
  });
}

function accepted(res, validate) {
  let body;
  try {
    body = res.json();
  } catch {
    return false;
  }
  if (overload) {
    refused.add(res.status === 503 ? 1 : 0);
    if (res.status === 503)
      return res.headers['Retry-After'] === '1' && body?.error?.code === 'SERVICE_UNAVAILABLE';
  }
  return res.status === 200 && validate(body);
}

export default function run() {
  const user = exec.vu.idInTest;
  const iteration = exec.vu.iterationInScenario;
  if (!iteration) sleep((user * 73 % 500) / 100);
  const session = fixture.sessions[user - 1];
  const issueNumber = (user * 104729 + iteration * 38183) % fixture.issueCount + 1;
  const key = fixture.key + '-' + issueNumber;
  const projectIssues = '/projects/' + fixture.projectId + '/issues?limit=20';
  const list = get(projectIssues, session, 'list');
  check(list, { 'valid list response': res => accepted(res, body => Array.isArray(body?.items) && body.items.length === 20) });

  // In addition to direct lookups, exercise a common filtered project view.
  const openIssues = (user + iteration) % 4 === 0;
  const query = openIssues
    ? `project = ${fixture.key} AND status != "Готово" ORDER BY rank`
    : 'key = ' + key;
  const projection = openIssues ? '&columns=status' : '';
  const operation = openIssues ? 'search-filtered' : 'search-key';
  const search = get('/query/search?limit=20&q=' + encodeURIComponent(query) + projection, session, operation);
  check(search, { ['valid ' + operation + ' response']: res => accepted(res, body => Array.isArray(body?.items) && (openIssues
    ? body.items.length === 20 && body.items.every(item =>
      typeof item?.key === 'string' && item.key.startsWith(fixture.key + '-') &&
      typeof item.values?.status === 'string' && item.values.status !== 'Готово',
    )
    : body.items[0]?.key === key)) });

  const issue = get('/issues/' + key, session, 'issue');
  check(issue, { 'valid issue response': res => accepted(res, body => body?.key === key) });
  // Stagger actions across active users as dispatchers read each result.
  sleep(overload ? 0.25 : 2 + ((user * 101 + iteration * 137) % 600) / 100);
}
