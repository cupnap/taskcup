import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Profiler } from 'node:inspector';
import { Session } from 'node:inspector/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { observabilityCpuGroupSchema, type ObservabilityCpuProfile } from '@taskcup/shared';
import { ApiError } from '../../core';

type Group = ObservabilityCpuProfile['groups'][number]['name'];

function profileGroup(frame: Profiler.ProfileNode['callFrame']): Group {
  if (frame.functionName === '(idle)') return 'idle';
  if (frame.functionName === '(garbage collector)') return 'garbageCollector';
  if (!frame.url && /^Compile/.test(frame.functionName)) return 'compiler';
  if (frame.functionName === '(program)' || frame.url.startsWith('node:') || frame.url.startsWith('internal/')) return 'runtime';
  if (frame.url.includes('/node_modules/')) return 'dependency';
  if (frame.url.includes('/apps/api/src/')) return 'taskcup';
  return 'other';
}

function summarize(profile: Profiler.Profile): ObservabilityCpuProfile {
  const groupByNode = new Map(profile.nodes.map(node=>[node.id,profileGroup(node.callFrame)]));
  const counts = new Map(observabilityCpuGroupSchema.options.map(name=>[name,0]));
  const samples = profile.samples ?? [];
  for (const sample of samples) {
    const group = groupByNode.get(sample) ?? 'other';
    counts.set(group,(counts.get(group) ?? 0)+1);
  }
  return {
    durationMs:Math.max(0,(profile.endTime-profile.startTime)/1000),
    samples:samples.length,
    groups:[...counts].map(([name,count])=>({name,samples:count})),
  };
}

@Injectable()
export class CpuProfiler implements OnModuleDestroy {
  private readonly shutdown = new AbortController();
  private active?: Promise<ObservabilityCpuProfile>;

  async capture(durationMs: number, disconnect: AbortSignal) {
    if (this.active) throw new ApiError(409,'DIAGNOSTIC_CAPTURE_BUSY','A CPU profile is already running');
    const signal = AbortSignal.any([this.shutdown.signal,disconnect]);
    this.active = this.sample(durationMs,signal);
    try {
      return await this.active;
    } finally {
      this.active = undefined;
    }
  }

  async onModuleDestroy() {
    this.shutdown.abort();
    await this.active?.catch(()=>undefined);
  }

  private async sample(durationMs: number, signal: AbortSignal) {
    const session = new Session();
    try {
      signal.throwIfAborted();
      // Connect via the in-process Inspector session. No listener or debugger port is opened.
      session.connect();
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval',{interval:5000});
      await session.post('Profiler.start');
      await delay(durationMs,undefined,{signal});
      return summarize((await session.post('Profiler.stop')).profile);
    } catch {
      throw new ApiError(503,'DIAGNOSTIC_CAPTURE_UNAVAILABLE','CPU profile could not be captured');
    } finally {
      session.disconnect();
    }
  }
}
