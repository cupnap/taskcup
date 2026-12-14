import {cpSync, mkdirSync, rmSync, statfsSync} from 'node:fs';
import {join, relative, sep} from 'node:path';
import type {FullResult, Reporter, TestCase, TestError, TestResult} from '@playwright/test/reporter';

const mib = 1024 ** 2;

export default class ArtifactReporter implements Reporter {
  private readonly outputDir = process.env.E2E_OUTPUT_DIR!;
  private readonly evidence = join(process.env.EVIDENCE_DIR!, 'playwright', process.env.E2E_RUN_ID ?? 'standalone');
  private monitor?: NodeJS.Timeout;
  private peak = 0;
  private failed = false;

  onBegin() {
    // Playwright and Chromium can suppress individual trace write errors. Detect a full
    // mount even if a worker subsequently exits and frees the space.
    const root = join(this.outputDir, '..');
    const sample = () => {
      const {blocks, bavail, bsize, ffree} = statfsSync(root);
      this.peak = Math.max(this.peak, (blocks - bavail) * bsize);
      if (bavail * bsize < 64 * mib || ffree < 128) {
        this.fail('Playwright tmpfs is nearly full at ' + root + '. Reduce E2E_WORKERS or raise the mount limit.');
      }
    };
    sample();
    this.monitor = setInterval(sample, 500).unref();
  }

  onError(error: TestError) {
    if (error.message?.includes('ENOSPC')) this.fail(error.message);
  }

  onTestEnd(test: TestCase, result: TestResult) {
    for (const error of result.errors) this.onError(error);
    if (result.status === test.expectedStatus || result.status === 'skipped' || result.status === 'interrupted') return;

    // Playwright reports finished attachments at test end. Copy the enclosing test
    // directory as well, so standalone files written via testInfo.outputPath survive.
    const attachments = result.attachments.flatMap(attachment => {
      if (!attachment.path) return [];
      const path = relative(this.outputDir, attachment.path);
      return path.startsWith('..' + sep) || !path.includes(sep) ? [] : [{attachment, path}];
    });
    const directory = attachments[0]?.path.split(sep)[0];
    if (!directory) return;
    const source = join(this.outputDir, directory);
    try {
      mkdirSync(this.evidence, {recursive: true});
      cpSync(source, join(this.evidence, directory), {recursive: true});
      for (const {attachment, path} of attachments) attachment.path = join(this.evidence, path);
      rmSync(source, {recursive: true, force: true});
    } catch (error) {
      this.fail('Could not save artifacts for ' + test.title + ' to ' + this.evidence + ': ' + String(error));
    }
  }

  onEnd(result: FullResult) {
    clearInterval(this.monitor);
    console.log('Playwright tmpfs peak sampled usage: ' + Math.ceil(this.peak / mib) + ' MiB');
    if (this.failed && result.status === 'passed') return Promise.resolve({status: 'failed' as const});
  }

  private fail(message: string) {
    if (!this.failed) console.error('[e2e artifacts] ' + message);
    this.failed = true;
  }
}
