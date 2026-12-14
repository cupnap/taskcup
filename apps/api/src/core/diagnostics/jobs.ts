import { Injectable } from '@nestjs/common';
import type { ObservabilityJob } from '@taskcup/shared';

@Injectable()
export class DiagnosticJobs {
  private readonly entries = new Map<string, ObservabilityJob>();

  list() {
    return [...this.entries.values()].map(job => ({...job})).sort((a,b) => a.name.localeCompare(b.name));
  }

  register(name: string) {
    if (this.entries.has(name)) throw Error('Duplicate diagnostic job ' + name);
    const job: ObservabilityJob = {name,state:'idle',nextRunAt:null,lastStartedAt:null,lastFinishedAt:null};
    this.entries.set(name,job);
    const entry = {
      schedule: (delay: number) => {
        if (job.state !== 'failed') job.state = 'scheduled';
        job.nextRunAt = new Date(Date.now()+delay).toISOString();
      },
      run: () => {
        job.state = 'running';
        job.nextRunAt = null;
        job.lastStartedAt = new Date().toISOString();
      },
      finish: (failed = false) => {
        job.state = failed ? 'failed' : 'idle';
        job.lastFinishedAt = new Date().toISOString();
      },
      remove: () => this.entries.delete(name),
    };
    return {...entry, async track<T>(work: () => Promise<T>) {
      entry.run();
      try {
        const result = await work();
        entry.finish();
        return result;
      } catch (error) {
        entry.finish(true);
        throw error;
      }
    }};
  }
}
