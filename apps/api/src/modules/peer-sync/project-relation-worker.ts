import {withProjectEvents} from './project-events';
import {Inject,Injectable} from '@nestjs/common';
import {ApiError,wakeWorkOnCommit} from '../../core';
import {TransferWorker} from '../../core/transfer-worker';
import {projectPassWork} from './project-passes';
import {ProjectRelations} from './project-relations';
import {SourceFailure} from './project-source';
import {projectWorkerActor,type ProjectActorContext} from './project-worker-actor';
import {PeerSyncStore} from './sync-store';

@Injectable()
export class ProjectRelationWorker extends TransferWorker {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(ProjectRelations) private readonly relations:ProjectRelations) {
    super({busyMs:0,idleMs:150,maxIdleMs:2000,retryMs:1000,wakeOn:{db:store.db,queue:projectPassWork}});
  }

  protected transferBatch() {
    return this.store.db.transaction(async tx=>{
      // The pass lock fences pause/disconnect. Local work needs neither a network lease nor a successful source read.
      const {rows:[job]}=await tx.client.query<ProjectActorContext>(`SELECT p.site_id AS "siteId",p.actor_id AS "actorId",
        p.credential,s.project_id AS "projectId",p.source_site_id AS "sourceId",origin.project_id AS "sourceProjectId",
        origin.version AS "sourceVersion",c.version AS "configVersion" FROM peer_project_passes p
        JOIN peer_sites s ON s.id=p.site_id JOIN peer_sites origin ON origin.id=p.source_site_id
        JOIN peer_sync_configurations c ON c.site_id=origin.id
        WHERE p.state='running' AND EXISTS(SELECT FROM peer_project_links e WHERE e.site_id=p.site_id AND e.ready)
        ORDER BY p.ready_at,p.site_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED FOR SHARE OF origin,s SKIP LOCKED`);
      if (!job) return false;
      let actor;
      try {actor=await projectWorkerActor(this.store,tx,job);}
      catch(error) {
        if (!(error instanceof SourceFailure && error.reason==='authorization') &&
          !(error instanceof ApiError && [403,404].includes(error.getStatus()))) throw error;
        await tx.client.query(`UPDATE peer_project_passes SET state='authorization',last_problem='authorization',
          lease=NULL,lease_until=NULL WHERE site_id=$1`,[job.siteId]);
        return true;
      }
      const changed=await withProjectEvents(this.store.db,tx,job,async transfer=>{
        const count=await this.relations.materialize(transfer,actor,job,true);
        transfer.recordChanges(count);
        return count;
      });
      if (changed) {
        await tx.client.query('UPDATE peer_project_passes SET processed=processed+$2 WHERE site_id=$1',[job.siteId,changed]);
      }
      wakeWorkOnCommit(tx.client,projectPassWork);
      return true;
    });
  }
}
