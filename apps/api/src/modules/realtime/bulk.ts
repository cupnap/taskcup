import {bulkTaskSubscriptionSchema, type Actor, type ProjectClientEvents, type ProjectServerEvents, type SubscriptionReply} from '@taskcup/shared';
import type {Socket} from 'socket.io';
import type {PoolClient} from 'pg';

type Client = Socket<ProjectClientEvents, ProjectServerEvents>;
type Subscription = {taskId:string; actorId:string; revision:string};
type TaskRevision = {id:string; actor_id:string; revision:string; finished:boolean};

const revision = `concat_ws(':',state,processed,succeeded) AS revision,
  state IN ('completed','failed','cancelled') AS finished`;

export class BulkTaskSockets {
  private readonly subscriptions = new Map<Client,Subscription>();
  private readonly timer: NodeJS.Timeout;
  private refreshing?: Promise<void>;

  constructor(
    private readonly db: Pick<PoolClient,'query'>,
    private readonly identity: (socket: Client) => Promise<Actor | null>,
  ) {
    this.timer = setInterval(() => {
      if (this.refreshing || !this.subscriptions.size) return;
      this.refreshing = this.refresh().catch(() => undefined).finally(() => { this.refreshing = undefined; });
    }, 600);
    this.timer.unref();
  }

  attach(socket: Client) {
    socket.on('bulk.task.subscribe', (input, reply) => {
      if (typeof reply !== 'function') return;
      void this.subscribe(socket,input).then(reply).catch(() => socket.disconnect(true));
    });
    socket.once('disconnect', () => this.subscriptions.delete(socket));
  }

  private async subscribe(socket: Client, input: unknown): Promise<SubscriptionReply> {
    const selection = bulkTaskSubscriptionSchema.safeParse(input);
    if (!selection.success) return {error:{code:'INVALID_INPUT',message:'Invalid task ID'}};
    const actor = await this.identity(socket);
    if (!actor) return {error:{code:'UNAUTHENTICATED',message:'Sign in required'}};
    const {taskId} = selection.data;
    const binding = actor.token?.id ?? null;
    const {rows:[task]} = await this.db.query<TaskRevision>(
      `SELECT id,actor_id,${revision} FROM bulk_tasks WHERE id=$1 AND actor_id=$2
         AND ($3::uuid IS NULL OR credential->>'tokenId'=$3::text)`, [taskId,actor.id,binding],
    );
    if (!task) return {error:{code:'NOT_FOUND',message:'Task not found'}};
    if (socket.connected) {
      this.subscriptions.delete(socket);
      if (!task.finished) this.subscriptions.set(socket,{taskId:task.id,actorId:actor.id,revision:task.revision});
    }
    return {ok:true};
  }

  private async refresh() {
    const subscriptions = [...this.subscriptions];
    const ids = [...new Set(subscriptions.map(([,subscription]) => subscription.taskId))];
    const {rows} = await this.db.query<TaskRevision>(
      `SELECT id,actor_id,${revision} FROM bulk_tasks WHERE id=ANY($1::uuid[])`, [ids],
    );
    const byId = new Map(rows.map(row => [row.id,row]));
    await Promise.all(subscriptions.map(async ([socket,subscription]) => {
      const task = byId.get(subscription.taskId);
      if (task?.revision === subscription.revision) return;
      const actor = await this.identity(socket);
      if (this.subscriptions.get(socket) !== subscription) return;
      if (!task || task.finished || actor?.id !== subscription.actorId || task.actor_id !== actor.id)
        this.subscriptions.delete(socket);
      if (!task || actor?.id !== subscription.actorId || task.actor_id !== actor.id) return;
      subscription.revision = task.revision;
      socket.emit('bulk.task.changed');
    }));
  }

  async close() {
    clearInterval(this.timer);
    this.subscriptions.clear();
    await this.refreshing;
  }
}
