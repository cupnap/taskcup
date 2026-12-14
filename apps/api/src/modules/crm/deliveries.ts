import {Inject,Injectable} from '@nestjs/common';
import {pageSchema,type Actor,type CrmWaitingDelivery} from '@taskcup/shared';
import {AccessService,Database,parse} from '../../core';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {EcosystemJobs} from '../ecosystem-jobs';
import {crmManage} from './settings';

type Row=Omit<CrmWaitingDelivery,'nextAttemptAt'> & {nextAttemptAt:Date};
const order={keys:[{column:'nextAttemptAt'}],id:{column:'id'}} as const;
const lane='crm';

@Injectable()
export class CrmDeliveries {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(EcosystemJobs) private readonly jobs:EcosystemJobs) {}

  async waiting(projectId:string,input:unknown) {
    const page=parse(pageSchema,input);
    const result=await queryPage<Row>(this.db,{
      sql:`SELECT j.id,split_part(j.kind,'.',2) AS kind,r.connection_id AS "connectionId",c.provider,r.record_id AS "recordId",
          j.attempts,j.ready_at AS "nextAttemptAt",j.last_error AS "lastError"
        FROM ecosystem_jobs j JOIN crm_records r ON r.id=j.subject_id AND r.project_id=j.project_id
        JOIN crm_connections c ON c.id=r.connection_id AND c.deleted_at IS NULL
        WHERE ecosystem_job_lane(j.kind)='${lane}' AND j.project_id=$1 AND j.finished_at IS NULL AND j.attempts>0`,
      values:[projectId],cursorContext:'crm.deliveries:'+projectId,
    },page,order);
    return {...result,items:result.items.map(row=>({...row,nextAttemptAt:row.nextAttemptAt.toISOString()}))};
  }

  retry(actor:Actor,projectId:string,ids?:string[]) {
    return this.db.transaction(async ({client})=>{
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,crmManage,projectId,client,undefined,'write');
      await requireLiveMutationToken(client,actor,projectId);
      return {retried:await this.jobs.retryNow(client,projectId,lane,ids)};
    });
  }
}
