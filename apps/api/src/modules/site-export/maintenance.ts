import { Inject, Injectable, type CanActivate, type ExecutionContext, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Client } from 'pg';
import { AccessService, ApiError, Database, type ActorRequest } from '../../core';
import { canUseSiteDuringMaintenance, readSiteMaintenance } from '../../core/site-maintenance';
import { healthProbe } from '../../core/health-probe';
import { databaseStream } from '../../core/database-transport';
import { closeListenConnection } from '../../core/listen-connection';

// Keep sign-in and recovery available so a new administrator session can end
// maintenance. Signed integration callbacks are deliberately outside this set.
const admission = new Map<string,RegExp>([
  ['GET',/^\/api\/(?:status|site-maintenance|policies\/admission|site\/settings|auth\/(?:setup|session-policy)|sso\/(?:discovery|factor|oidc\/[0-9a-f-]{36}\/callback))\/?$/i],
  ['POST',/^\/api\/(?:auth\/(?:setup|login|logout|captcha|password\/renew|mfa\/complete|passkey(?:\/options)?)|sso\/(?:oidc|saml)\/[0-9a-f-]{36}\/(?:start|callback))\/?$/i],
]);

@Injectable()
export class MaintenanceGuard implements CanActivate,OnApplicationBootstrap,OnModuleDestroy {
  private readonly stream = databaseStream();
  private listener?: Client;
  private retry?: NodeJS.Timeout;
  private stopping = false;
  private enabled?: boolean;
  private starting?: Promise<void>;

  constructor(@Inject(Database) private readonly db: Database,@Inject(AccessService) private readonly access: AccessService) {}

  onApplicationBootstrap() {
    return this.listen();
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearTimeout(this.retry);
    await this.starting;
    if (this.listener) await closeListenConnection(this.listener);
  }

  private listen() {
    const client = new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:3000,
      query_timeout:3000,keepAlive:true,stream:this.stream});
    this.listener = client;
    const reconnect = () => {
      if (this.listener!==client || this.stopping) return;
      this.enabled = undefined;
      this.listener = undefined;
      void client.end().catch(()=>undefined);
      this.retry = setTimeout(()=>void this.listen(),1000);
      this.retry.unref();
    };
    client.on('error',reconnect);
    client.on('end',reconnect);
    let notifications = 0;
    client.on('notification',message=>{
      if (this.listener!==client || message.channel!=='taskcup_site_maintenance') return;
      notifications++;
      this.enabled = message.payload==='1';
    });
    this.starting = (async ()=>{
      await client.connect();
      await client.query('LISTEN taskcup_site_maintenance');
      const observed = notifications;
      const enabled = await readSiteMaintenance(client);
      if (this.listener===client && observed===notifications) this.enabled = enabled;
    })().catch(reconnect);
    return this.starting;
  }

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<ActorRequest>();
    const method = req.method==='HEAD' ? 'GET' : req.method;
    if (healthProbe(method,req.path) || admission.get(method)?.test(req.path)) return true;
    if (this.enabled===undefined) await this.starting;
    if (!(this.enabled ?? await readSiteMaintenance(this.db.pool))) return true;
    if (await canUseSiteDuringMaintenance(this.access,req.actor)) return true;
    req.res?.setHeader('Retry-After','60');
    throw new ApiError(503,'SITE_MAINTENANCE','Taskcup is temporarily unavailable for maintenance');
  }
}
