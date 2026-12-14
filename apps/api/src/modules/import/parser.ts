import {Injectable,type OnModuleDestroy} from '@nestjs/common';
import {Worker} from 'node:worker_threads';
import {ApiError} from '../../core/errors';
import type {ParserInput,ParserResponse} from './parser-child';

const workerFailure = () => new ApiError(503,'IMPORT_WORKER_BUSY','Import validation is temporarily unavailable');

@Injectable()
export class ImportParser implements OnModuleDestroy {
  private readonly workers = new Set<Worker>();
  private readonly waiting: (()=>void)[] = [];
  private used = 0;
  private closed = false;

  async validate(input:ParserInput,signal?:AbortSignal) {
    if (input.kind === 'legacy') await this.reserve();
    try {
      if (this.closed || signal?.aborted) throw workerFailure();
      return await this.execute(input,signal);
    } finally {
      if (input.kind === 'legacy') this.release();
    }
  }

  private async reserve() {
    if (this.used < 2) {
      this.used++;
      return;
    }
    await new Promise<void>((resolve,reject) => {
      const ready = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(ready),1);
        reject(workerFailure());
      },10_000);
      this.waiting.push(ready);
    });
  }

  private release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.used--;
  }

  private execute(input:ParserInput,signal?:AbortSignal) {
    return new Promise<Extract<ParserResponse,{ok:true}>>((resolve,reject) => {
      // The application and its isolated validation entry point also run from TypeScript in the production image.
      const worker = new Worker(require.resolve('./parser-child'),{
        execArgv:['--require',require.resolve('tsx/cjs')],workerData:input,
        resourceLimits:input.kind === 'file'
          ? {maxOldGenerationSizeMb:64,maxYoungGenerationSizeMb:12,stackSizeMb:2}
          : {maxOldGenerationSizeMb:128},
      });
      this.workers.add(worker);
      const abort = () => { void worker.terminate(); };
      signal?.addEventListener('abort',abort,{once:true});
      worker.once('message',(message:ParserResponse) => {
        if (message.ok) resolve(message);
        else reject(new ApiError(message.status,message.code,message.message));
      });
      worker.once('error',error => {
        reject('code' in error && error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? new ApiError(413,'IMPORT_PARSE_LIMIT','Import data exceeds the parser memory limit') : workerFailure());
      });
      worker.once('exit',() => {
        this.workers.delete(worker);
        signal?.removeEventListener('abort',abort);
        reject(workerFailure());
      });
    });
  }

  async onModuleDestroy() {
    this.closed = true;
    for (const release of this.waiting.splice(0)) release();
    await Promise.all([...this.workers].map(worker => worker.terminate()));
  }
}
