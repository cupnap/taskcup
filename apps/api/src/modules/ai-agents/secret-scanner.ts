import {Injectable, Logger, type OnModuleDestroy} from '@nestjs/common';
import {extname, join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {ApiError} from '../../core';
import type {ScanItem, ScanRequest, ScanResult, ScanWait} from './secret-scan';

// The work limit keeps one chunk far below checkMs: that timeout only catches a stuck worker.
const chunkCharacters = 16_384;

export class SecretCheckBusy extends ApiError {
  constructor() { super(429, 'AGENT_CHECK_BUSY', 'Texts cannot be checked for agent secrets right now. Try again shortly'); }
}

type Job = {
  secrets: Omit<ScanRequest, 'items'>; chunks: ScanItem[][]; results: ScanResult[];
  resolve: (results: ScanResult[]) => void; reject: (error: Error) => void; unwatch: () => void;
};

function chunked(items: readonly ScanItem[]) {
  const chunks: ScanItem[][] = [];
  let size = 0;
  for (const item of items) {
    if (!chunks.length || size + item.text.length > chunkCharacters) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(item);
    size += item.text.length;
  }
  return chunks;
}

// Secret checks run in a worker thread, one chunk at a time, and owners take turns: a long or failing check
// of one project costs another project at most one chunk. A check that fails is an error, never a result.
@Injectable()
export class SecretScanner implements OnModuleDestroy {
  protected readonly limits: {checkMs: number; waitMs: number} = {checkMs: 10_000, waitMs: 20_000};
  private readonly logger = new Logger(SecretScanner.name);
  private readonly queues = new Map<string, Job[]>();
  private worker?: Worker;
  private active?: {id: number; job: Job; timer: NodeJS.Timeout};
  private sequence = 0;

  readonly scan = ({items, ...secrets}: ScanRequest, {signal, waitMs = this.limits.waitMs}: ScanWait = {}) => new Promise<ScanResult[]>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SecretCheckBusy());
      return;
    }
    const cancel = () => this.settle(job);
    const timer = waitMs === null ? undefined : setTimeout(cancel, waitMs);
    signal?.addEventListener('abort', cancel);
    const job: Job = {secrets, chunks: chunked(items), results: [], resolve, reject, unwatch: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }};
    this.queues.set(secrets.owner, [...this.queues.get(secrets.owner) ?? [], job]);
    this.next();
  });

  onModuleDestroy() {
    for (const job of [...this.queues.values()].flat()) this.settle(job);
    this.stop();
  }

  protected createWorker() {
    const extension = extname(__filename);
    return new Worker(join(__dirname, 'secret-scan.worker' + extension), {
      execArgv: extension === '.ts' ? ['--import', 'tsx'] : [],
      resourceLimits: {maxOldGenerationSizeMb: 256},
    });
  }

  private start() {
    const worker = this.createWorker();
    worker.on('message', ({id, results}: {id: number; results: ScanResult[]}) => {
      if (this.active?.id !== id) return;
      const {job, timer} = this.active;
      clearTimeout(timer);
      this.active = undefined;
      job.results.push(...results);
      job.chunks.shift();
      if (!job.chunks.length) this.settle(job, job.results);
      this.next();
    });
    worker.on('error', error => { if (this.worker === worker) this.fail(error.message); });
    worker.on('exit', () => { if (this.worker === worker) this.fail('exited'); });
    worker.unref();
    return worker;
  }

  private next() {
    const turn = this.queues.entries().next().value;
    if (this.active || !turn) return;
    const [owner, jobs] = turn;
    this.queues.delete(owner);
    this.queues.set(owner, jobs);
    const job = jobs[0]!;
    const id = ++this.sequence;
    this.active = {id, job, timer: setTimeout(() => this.fail('timed out'), this.limits.checkMs)};
    this.worker ??= this.start();
    this.worker.postMessage({id, request: {...job.secrets, items: job.chunks[0]}});
  }

  private settle(job: Job, results?: ScanResult[]) {
    job.unwatch();
    const {owner} = job.secrets;
    const left = (this.queues.get(owner) ?? []).filter(item => item !== job);
    if (left.length) this.queues.set(owner, left);
    else this.queues.delete(owner);
    if (results) job.resolve(results);
    else job.reject(new SecretCheckBusy());
  }

  // Only the check that was running fails; the others go on with a new worker.
  private fail(reason: string) {
    this.logger.warn('Secret check worker ' + reason);
    const job = this.active?.job;
    this.stop();
    if (job) this.settle(job);
    this.next();
  }

  private stop() {
    const worker = this.worker;
    this.worker = undefined;
    clearTimeout(this.active?.timer);
    this.active = undefined;
    void worker?.terminate();
  }
}
