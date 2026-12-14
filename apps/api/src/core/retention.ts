import { Inject, Logger, Optional, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';

import { DiagnosticJobs } from './diagnostics/jobs';

export abstract class Retention implements OnApplicationBootstrap, OnModuleDestroy {
  @Optional() @Inject(DiagnosticJobs) private readonly jobs?: DiagnosticJobs;
  private job?: ReturnType<DiagnosticJobs['register']>;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  protected readonly batchSize: number = 1000;
  protected readonly idleDelayMs: number = 3600000;

  abstract purge(): Promise<number | null>;

  onApplicationBootstrap() {
    this.job=this.jobs?.register('retention.' + this.constructor.name);
    this.schedule(0);
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
    this.job?.remove();
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.job?.schedule(ms);
    this.timer = setTimeout(() => {
      this.running = (this.job?.track(() => this.purge()) ?? this.purge()).then(
        count => this.schedule(count === this.batchSize ? 0 : this.idleDelayMs),
        () => { Logger.warn('Cleanup failed',this.constructor.name); this.schedule(3600000); },
      );
    },ms);
    this.timer.unref();
  }
}
