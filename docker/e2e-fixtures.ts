import type {FullConfig, FullResult, Reporter, Suite, TestError} from '@playwright/test/reporter';
import {readFileSync} from 'node:fs';
import {relative, resolve} from 'node:path';
import ts from 'typescript';

const fixtures = new Set([
  'greenmail', 'dns-fixture', 'policy-peer', 'peer-fixture', 'slack-fixture', 'plugin-comments',
  'plugin-db', 'plugin-ecosystem', 'vcs-gitlab', 'webhook-receiver', 'ai-fixture', 'incidents-fixture', 'push-fixture',
]);
const prefix = '@fixture:';
const greenmail = resolve('apps/api/test/fixtures/greenmail.ts');
const mailTag = prefix + 'greenmail';

function usesMail(file: string, visited = new Set<string>()): boolean {
  if (file === greenmail) return true;
  if (visited.has(file)) return false;
  visited.add(file);
  const source = readFileSync(file, 'utf8');
  if (/[`'"](?:\/api\/admin\/mail\/smtp\b|(?:https?:\/\/)?greenmail\b)/i.test(source)) return true;
  return ts.preProcessFile(source, true, true).importedFiles.some(({fileName}) => {
    if (!fileName.startsWith('.')) return false;
    const dependency = ts.resolveModuleName(fileName, file, {}, ts.sys).resolvedModule?.resolvedFileName;
    return dependency !== undefined && usesMail(dependency, visited);
  });
}

// Used with --list so Playwright resolves projects, grep, paths and implicit dependencies.
export default class FixtureReporter implements Reporter {
  private readonly required = new Set<string>();
  private readonly errors = new Set<string>();
  private administratorCount = 0;

  onBegin(_config: FullConfig, suite: Suite) {
    const lint = process.env.E2E_FIXTURES_LINT === '1';
    const mailByFile = new Map<string, boolean>();
    for (const test of suite.allTests()) {
      // Each test attempt may claim a fresh account and cannot reuse a dirty one.
      this.administratorCount += 1 + test.retries;
      const {file} = test.location;
      for (const tag of test.tags) {
        if (!tag.startsWith(prefix)) continue;
        const fixture = tag.slice(prefix.length);
        if (fixtures.has(fixture)) this.required.add(fixture);
        else this.errors.add(`${relative(process.cwd(), file)} uses unknown fixture tag ${tag}`);
      }
      if (!lint) continue;
      if (!mailByFile.has(file)) mailByFile.set(file, usesMail(file));
      if (mailByFile.get(file) && !test.tags.includes(mailTag))
        this.errors.add(`${relative(process.cwd(), file)}:${test.location.line} requires ${mailTag}`);
    }
  }

  onError(error: TestError) {
    console.error(error.message);
  }

  onEnd({status}: FullResult) {
    for (const error of this.errors) console.error(error);
    if (this.errors.size > 0) return Promise.resolve({status: 'failed' as const});
    if (status === 'passed') {
      const fixtures = [...this.required].sort();
      const plan = process.env.E2E_FIXTURES_PLAN === '1' ? [this.administratorCount, ...fixtures] : fixtures;
      console.log(plan.join(' '));
    }
  }
}
