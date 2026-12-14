import { Logger } from '@nestjs/common';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './bootstrap';
import { ClusterMembership } from './core/cluster';
import { registerDatabaseConnectionCheck } from './core/database';
import { withDatabaseShutdown } from './core/database-transport';
import { ApiError } from './core/errors';
import { activeAttachmentDirectory, configureActiveAttachmentDirectory } from './modules/site-export/archive-storage';

async function serve(signal: AbortSignal, replaced: AbortSignal, drainDelay: number) {
  const app = await createApp();
  const cluster = app.get(ClusterMembership);
  let watchdog: NodeJS.Timeout | undefined;
  try {
    await app.listen(Number(process.env.PORT ?? 3000), process.env.TASKCUP_BIND_HOST ?? '0.0.0.0');
    if (process.env.NODE_ENV === 'production') {
      // The watchdog replaces a stuck worker independently of HTTP liveness.
      watchdog = setInterval(() => {
        if (cluster.isLive(15_000)) return;
        Logger.error('Restarting after a stalled outbox handler', 'Taskcup');
        process.exit(1);
      }, 1000).unref();
    }
    const done = AbortSignal.any([signal, replaced]);
    if (!done.aborted)
      await new Promise<void>(resolve => done.addEventListener('abort', () => resolve(), {once: true}));
    if (signal.aborted) await Promise.all([cluster.beginDrain(), delay(drainDelay)]);
  } finally {
    clearInterval(watchdog);
    await app.close();
  }
}

async function main(databaseShutdown: AbortController) {
  const drainDelay = Number(process.env.TASKCUP_DRAIN_DELAY_MS ?? 0);
  if (!Number.isInteger(drainDelay) || drainDelay < 0 || drainDelay > 60_000)
    throw Error('Invalid TASKCUP_DRAIN_DELAY_MS');
  const root = process.env.ATTACHMENTS_DIR;
  const stopping = new AbortController();
  let databaseDeadline: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopping.signal.aborted) return;
    stopping.abort();
    // Let in-flight work finish during the drain. A silent database cannot
    // enforce SQL deadlines or acknowledge the client closing its session.
    databaseDeadline = setTimeout(() => databaseShutdown.abort(), drainDelay + 10_000).unref();
  };
  process.on('SIGTERM', stop).on('SIGINT', stop);
  try {
    while (!stopping.signal.aborted) {
      const directory = await configureActiveAttachmentDirectory(root);
      const replaced = new AbortController();
      const unregister = registerDatabaseConnectionCheck(async client => {
        if (root && directory !== await activeAttachmentDirectory(client, root)) {
          // Existing workers retain the old paths. Reopen the site before they use the restored schema.
          process.execve?.(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
            ...process.env, ATTACHMENTS_DIR: root,
          });
          replaced.abort();
          throw new ApiError(503, 'SITE_MAINTENANCE', 'Taskcup is reopening the restored site');
        }
      });
      try {
        await serve(stopping.signal, replaced.signal, drainDelay);
      } catch (error) {
        if (!replaced.signal.aborted) throw error;
      } finally {
        unregister();
      }
    }
  } finally {
    clearTimeout(databaseDeadline);
    process.off('SIGTERM', stop).off('SIGINT', stop);
  }
}
const databaseShutdown = new AbortController();
void withDatabaseShutdown(databaseShutdown.signal, () => main(databaseShutdown));
