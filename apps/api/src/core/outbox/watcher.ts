import { Client, type Pool } from 'pg';
import { BackgroundPoll } from '../background-poll';
import { closeListenConnection } from '../listen-connection';
import { readVisiblePosition } from './storage';

const channel = 'taskcup_outbox_events';
const replayChannel = 'taskcup_outbox_replay';

export class OutboxWatcher {
  private readonly poll: BackgroundPoll;
  private listener?: Client;
  private previous: string | null | undefined;

  constructor(
    private readonly pool: Pool,
    private readonly wakeSubscribers: () => void,
    private readonly wakeReplays: () => void,
    onError: (error: unknown) => number,
  ) {
    this.poll = new BackgroundPoll(() => this.tick(), {
      preserveDelayOnWake: true,
      onError: error => {
        this.previous = undefined;
        return onError(error);
      },
    });
  }

  start() {
    this.poll.start();
  }

  async stop() {
    // Let connect/LISTEN finish before closing the session. Ending a client
    // while it connects can leave the pending connect promise unresolved.
    await this.poll.stop();
    const listener = this.listener;
    this.listener = undefined;
    if (listener) await closeListenConnection(listener);
  }

  private async tick() {
    if (!this.listener) await this.listen();
    const { position, blocked } = await readVisiblePosition(this.pool);
    if (position !== this.previous) {
      this.previous = position;
      this.wakeSubscribers();
    }
    // NOTIFY follows commit. A different transaction can still hold xmin,
    // so keep checking until readers can safely advance past these rows.
    return blocked ? 80 : undefined;
  }

  private async listen() {
    const client = new Client({ ...this.pool.options, connectionTimeoutMillis: 3000, query_timeout: 3000, keepAlive: true });
    this.listener = client;
    let listening = false;
    const disconnected = () => {
      if (this.listener !== client || !listening) return;
      this.listener = undefined;
      this.previous = undefined;
      this.poll.wake();
      void closeListenConnection(client).catch(() => undefined);
    };
    client.on('error', disconnected);
    client.on('end', disconnected);
    client.on('notification', message => {
      if (this.listener !== client) return;
      if (message.channel === channel) this.poll.wake();
      if (message.channel === replayChannel) this.wakeReplays();
    });
    try {
      await client.connect();
      // Establish LISTEN before inspecting the table to cover commits
      // that happened while this connection was down.
      await client.query(`LISTEN ${replayChannel}`);
      await client.query(`LISTEN ${channel}`);
      listening = true;
      this.wakeReplays();
    } catch (error) {
      if (this.listener === client) this.listener = undefined;
      await closeListenConnection(client).catch(() => undefined);
      throw error;
    }
  }
}
