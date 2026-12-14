import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import {Inject,Injectable,Logger,type OnApplicationBootstrap,type OnModuleDestroy} from '@nestjs/common';
import {Resolver} from 'node:dns/promises';
import {Database} from '../../core';
import {appendAudit} from '../../core/audit';

export class DomainDns {
  async txt(name:string) {
    const resolver = new Resolver({timeout:2500,tries:2});
    if (process.env.SSO_DNS_RESOLVER) resolver.setServers([process.env.SSO_DNS_RESOLVER]);
    return resolver.resolveTxt('_taskcup-verification.'+name+'.');
  }

  async check(name:string,challenge:string) {
    try {
      const answers = await this.txt(name);
      return answers.some(record=>record.join('')===challenge) ? 'verified' : 'missing';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code==='ENODATA' || code==='ENOTFOUND' ? 'missing' : 'unavailable';
    }
  }
}

type Check = {id:string;name:string;challenge:string;lease:string};
type Change = 'expiring'|'restored'|'unverified';

@Injectable()
export class DomainRecheck implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;
  private stopped=false;
  private timer?:NodeJS.Timeout;
  private running?:Promise<void>;
  constructor(@Inject(Database) private readonly db:Database,@Inject(DomainDns) private readonly dns:DomainDns, @Inject(DiagnosticJobs) jobs: DiagnosticJobs) {
    this.diagnostic = jobs.register('sso.domain-recheck');
  }

  onApplicationBootstrap() { this.schedule(0); }
  async onModuleDestroy() {
    this.stopped=true;
    clearTimeout(this.timer);
    await this.running;
    this.diagnostic.remove();
  }
  private schedule(delay:number) {
    if (this.stopped) return;
    this.diagnostic.schedule(delay);
    this.timer=setTimeout(()=>{
      this.running=this.diagnostic.track(()=>this.checkDue()).then(count=>this.schedule(count===4?0:60_000),()=>{
        Logger.warn('Domain verification retry deferred',DomainRecheck.name);
        this.schedule(60_000);
      });
    },delay);
    this.timer.unref();
  }

  async checkDue() {
    // Claim at most four short leases. DNS runs after the claim has committed.
    const {rows} = await this.db.pool.query<Check>(`
      WITH due AS (SELECT id FROM sso_domains WHERE verified_at IS NOT NULL AND check_due_at<=statement_timestamp()
        ORDER BY check_due_at,id LIMIT 4 FOR UPDATE SKIP LOCKED)
      UPDATE sso_domains d SET check_due_at=statement_timestamp()+interval '2 minutes',check_lease=gen_random_uuid()
      FROM due WHERE d.id=due.id RETURNING d.id,d.name,d.challenge,d.check_lease AS lease`);
    await Promise.all(rows.map(row=>this.recheck(row)));
    return rows.length;
  }

  private async recheck(row:Check) {
    const status = await this.dns.check(row.name,row.challenge);
    await this.db.transaction(async tx=>{
      const {client} = tx;
      const {rows:[current]} = await client.query<{expiring:boolean;expired:boolean}>(`
        SELECT verification_expires_at IS NOT NULL AS expiring,verification_expires_at<=statement_timestamp() AS expired
        FROM sso_domains WHERE id=$1 AND check_lease=$2 AND verified_at IS NOT NULL FOR UPDATE`,[row.id,row.lease]);
      if (!current) return;
      let change:Change|undefined;
      if (status==='verified') {
        await client.query(`UPDATE sso_domains SET verified_at=statement_timestamp(),verification_expires_at=NULL,check_lease=NULL,
          check_due_at=statement_timestamp()+interval '1 day' WHERE id=$1`,[row.id]);
        if (current.expiring) change='restored';
      } else if (status==='unavailable') {
        // A transient resolver failure gives no evidence of ownership loss.
        await client.query(`UPDATE sso_domains SET check_lease=NULL,check_due_at=statement_timestamp()+interval '1 hour'
          WHERE id=$1`,[row.id]);
      } else if (current.expired) {
        await client.query(`UPDATE sso_domains SET verified_at=NULL,claimed=false,approved=false,provider_id=NULL,
          verification_expires_at=NULL,check_lease=NULL WHERE id=$1`,[row.id]);
        change='unverified';
      } else {
        await client.query(`UPDATE sso_domains SET verification_expires_at=coalesce(verification_expires_at,statement_timestamp()+interval '14 days'),
          check_due_at=least(statement_timestamp()+interval '1 day',verification_expires_at),check_lease=NULL WHERE id=$1`,[row.id]);
        if (!current.expiring) change='expiring';
      }
      if (change) {
        await appendAudit(client,{id:row.id},{action:'sso.manage',via:'system',actorId:null,credentialId:null,projectId:null,
          objectId:row.id,ip:null,userAgent:'other',details:{method:'DNS',route:'sso/domain/'+change}});
        tx.publish({type:'sso.configuration.changed',payload:{kind:'domain',id:row.id}});
      }
    });
  }
}
