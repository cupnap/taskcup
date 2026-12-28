import {readdirSync, readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {join} from 'node:path';
import {domainToASCII, fileURLToPath, pathToFileURL} from 'node:url';

const reserved = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/u;
const localServices = new Set([
  'ai-fixture', 'api', 'api-replica', 'attachment-s3', 'confluence-fixture', 'crm-fixture',
  'directory-fixture', 'dns-fixture', 'figma-e2e', 'fixture', 'incidents-fixture', 'ocr',
  'oidc-fixture', 'peer-fixture', 'plugin-comments', 'policy-peer', 'postgres', 'push-fixture',
  'slack-fixture', 'taskcup-edge', 'teams-fixture', 'test-db', 'vcs-gitlab', 'web', 'webhook-receiver',
]);
// Exact public endpoints and specifications referenced by integration and format tests.
const publicHosts = new Set(`
  accounts.google.com api.atlassian.com api.bitbucket.org api.botframework.com api.clickup.com
  api.github.com api.trello.com api.twilio.com api.zoom.us app.asana.com app.clickup.com
  app.hubspot.com appleid.apple.com appsforoffice.microsoft.com asana.com auth.atlassian.com
  bitbucket.org bugzilla.readthedocs.io chatgpt.com claude.ai claude.com code.visualstudio.com
  confluence.atlassian.com cursor.com dev.azure.com dev.loom.com devblogs.microsoft.com
  developer.atlassian.com developer.clickup.com developer.monday.com developer.salesforce.com
  developer.zendesk.com developers.asana.com developers.figma.com developers.google.com
  developers.hubspot.com developers.make.com developers.openai.com developers.zoom.us
  docs.aws.amazon.com docs.datadoghq.com docs.gitea.com docs.github.com docs.gitlab.com
  docs.google.com docs.newrelic.com docs.oasis-open.org docs.ollama.com docs.sentry.io
  docs.slack.dev drive.google.com embed.figma.com fcm.googleapis.com figma.com
  getsentry-sentry.mintlify.app gitea.com github.com github.github.com gitlab.com help.asana.com
  help.clickup.com hooks.slack.com html.spec.whatwg.org learn.microsoft.com linear.app
  litetracker.com login.botframework.com login.microsoftonline.com loom.com lucid.app lucidchart.com
  maxmind.com maxmind.github.io miro.com oembed.com ogp.me one.newrelic.com platform.claude.com
  purl.org schema.postman.com schemas.microsoft.com schemas.openxmlformats.org schemas.xmlsoap.org
  sentry.io slack.com smba.trafficmanager.net sns.eu-central-1.amazonaws.com soap.sforce.com
  sts.windows.net support.apple.com support.atlassian.com support.fogbugz.com support.google.com
  support.microsoft.com support.monday.com support.mozilla.org support.pagerduty.com
  textile-lang.com trac-hacks.org trac.edgewall.org trello.com updates.push.services.mozilla.com
  insiders.vscode.dev uploads.linear.app us02web.zoom.us viewer.diagrams.net vscode.dev vssps.dev.azure.com
  web.push.apple.com wns.notify.windows.com www.bugzilla.org www.cursor.com www.dropbox.com
  www.figma.com www.googleapis.com www.jetbrains.com www.loom.com www.postgresql.org www.redmine.org
  www.rfc-editor.org www.servicenow.com www.twilio.com www.w3.org www.yandex.ru zoom.us
`.trim().split(/\s+/u));
const label = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?`;
const domain = String.raw`(?:${label}\.)+[\p{L}][\p{L}\p{N}-]*`;
const address = new RegExp(
  String.raw`(?<url>(?:https?|wss?|ftps?|ldaps?|smtps?|imaps?|postgres(?:ql)?):\/\/(?:[^/\s'"<>\x60@]+@)?(?<urlHost>\[[a-f0-9:.]+\]|[\p{L}\p{N}][\p{L}\p{N}.-]*))|` +
  String.raw`(?<mail>(?:[a-z0-9_+.%!#$&*=?^|~-]+|(?<=\}))@(?<mailHost>${domain}))|` +
  String.raw`(?<quote>['"\x60])(?<bareHost>${domain})\k<quote>`, 'giu',
);
// Dotted literals can also be permission names or filenames. Check common public
// suffixes and any literal explicitly assigned as a domain or host.
const publicSuffix = /\.(?:ai|app|biz|cloud|co|com|de|dev|edu|fr|gg|gov|info|io|me|net|online|org|ru|site|tech|uk|us|xyz)$/u;
const hostAssignment = /\b(?:[a-z]+_)?(?:domain|host|hostname)s?["']?\s*[:=]\s*$/iu;

// Fixed hostnames that exercise rejection logic or provider-specific parsing. A user name before a concatenated password reads as a host.
const fixtureHosts = new Map([
  ['apps/api/test/ai-agent-runtime.api.test.ts', ['metadata.google.internal']],
  ['apps/api/test/issues-attachment-review.api.test.ts', ['metadata.google.internal']],
  ['apps/api/test/incidents.api.test.ts', ['fixture.invalid.lightning.force.com', 'taskcup-fixture.service-now.com']],
  ['apps/api/test/project-source-url.unit.test.ts', [
    'a', 'acme.atlassian.net', 'files.s3.amazonaws.com', 'files.s3.eu-west-1.amazonaws.com', 'medium.com', 'reader', 'unpkg.com',
    'web.archive.org', 'wiki', 'www.google.com', 'www.notion.so', 'www.npmjs.com', 'www.youtube.com',
  ]],
  ['apps/api/test/project-sync-media.api.test.ts', ['api.media.atlassian.com']],
  ['apps/api/test/project-sync-monday-quota.api.test.ts', [
    'api.monday.com', 'company.monday.com', 'other.monday.com', 'second.monday.com',
  ]],
  ['apps/api/test/project-sync-monday.api.test.ts', ['company.monday.com']],
  ['apps/api/test/project-sync-monday.unit.test.ts', ['company.monday.com']],
  ['apps/api/test/project-sync-parent-address.api.test.ts', ['acme.atlassian.net', 'api.monday.com']],
  ['apps/api/test/project-sync-web-links.api.test.ts', ['reader']],
  ['apps/api/test/project-writeback-ordinary.api.test.ts', ['xn--e1afmkfd.xn--p1ai']],
  ['apps/api/test/push-review.api.test.ts', [
    'evilnotify.windows.com', 'fcm.xn--googlepis-5yh.com', 'metadata.google.internal', 'xn--fcm-googleapis-abc.com',
  ]],
]);
const nonAddressLiterals = new Map([
  ['apps/api/test/project-source-keys.unit.test.ts', ['monday.com']],
  ['apps/web/src/i18n/bundled-packs.unit.test.ts', ['automation.cloud', 'identity.ru']],
  ['docker/chat-slack-fixture.mjs', ['conversations.info']],
]);

function fixtureSyntax(file, line, match) {
  const {urlHost, mailHost, bareHost} = match.groups;
  if (bareHost && nonAddressLiterals.get(file)?.includes(bareHost)) return true;
  if (mailHost && file === 'apps/api/test/chat-teams.api.test.ts') {
    // Teams thread IDs use an at sign inside the conversation identifier.
    return line.slice(0, match.index).endsWith('19:') && /^(?:thread\.tacv2|thread\.v2)$/u.test(mailHost);
  }
  if (mailHost === 'gmail.com' && file === 'apps/api/test/sso-oidc-social.unit.test.ts') {
    // The local part deliberately exceeds the maximum length to exercise Google normalization.
    return match[0] === '@gmail.com' && line.slice(0, match.index).endsWith("\${'a'.repeat(65)}");
  }
  // SQL concatenates a numeric label between the hostname prefix and the reserved suffix.
  const tail = line.slice(match.index + match[0].length);
  return Boolean(urlHost?.endsWith('-') && /^'\|\|(?:n|site)\|\|'\.example\.test(?:['/]|$)/u.test(tail));
}

export function unapprovedAddresses(text, file) {
  const violations = [];
  for (const [index, line] of text.split('\n').entries()) {
    for (const match of line.matchAll(address)) {
      const {urlHost, mailHost, bareHost} = match.groups;
      const rawHost = (urlHost ?? mailHost ?? bareHost).toLowerCase().replace(/\.$/u, '');
      const host = domainToASCII(rawHost) || rawHost;
      if (bareHost && !publicSuffix.test(host) && !hostAssignment.test(line.slice(0, match.index))) continue;
      // The network policy tests use both standard and legacy numeric address syntax.
      if (fixtureSyntax(file, line, match) || reserved.test(host) ||
        (!mailHost && (localServices.has(host) || publicHosts.has(host) || fixtureHosts.get(file)?.includes(host) ||
        isIP(host.replace(/^\[|\]$/gu, ''))))) continue;
      violations.push({line: index + 1, host});
    }
  }
  return violations;
}

const excludedDirectories = new Set(['.claude', '.git', '.gradle', '.vite', 'build', 'coverage', 'dist', 'docs', 'node_modules', 'out', 'pitches', 'test-results']);
const sourceExtensions = /\.(?:cjs|csv|eml|html|java|js|json|jsonl|kt|md|mjs|py|sh|sql|ts|tsx|txt|xml|ya?ml)$/u;

function* fixtureFiles(root, inFixtureDirectory = false) {
  for (const entry of readdirSync(root, {withFileTypes: true})) {
    const path = join(root, entry.name);
    if (entry.isDirectory() && !excludedDirectories.has(entry.name)) {
      yield* fixtureFiles(path, inFixtureDirectory || /^(?:e2e|fixtures?|tests?)$/u.test(entry.name));
    } else if (entry.isFile() && sourceExtensions.test(entry.name) && !entry.name.endsWith('lock.json') &&
      (inFixtureDirectory || /(?:^|[.-])(?:fixture|perf|spec|test)\.[^.]+$/u.test(entry.name))) {
      yield path;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const file of fixtureFiles(root)) {
    const path = file.slice(root.length);
    if (path === 'docker/fixture-addresses.test.mjs') continue;
    for (const {line, host} of unapprovedAddresses(readFileSync(file, 'utf8'), path)) {
      console.error(`${path}:${line} Unapproved fixture address ${host}`);
      process.exitCode = 1;
    }
  }
}
