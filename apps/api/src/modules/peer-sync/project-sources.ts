import {Inject,Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {requireOutgoingDomain} from '../../core/outbound-policy';
import {ProjectSourceRegistry} from './providers/project-registry';
import {findingProject,SourceFailure,type ProjectSource} from './project-source';
import {PeerSyncStore,notFound} from './sync-store';

@Injectable()
export class ProjectSources {
  constructor(@Inject(PeerSyncStore) readonly store:PeerSyncStore,@Inject(ProjectSourceRegistry) private readonly providers:ProjectSourceRegistry) {}
  async connect(actor:Actor,projectId:string,siteId:string,signal:AbortSignal):Promise<ProjectSource> {
    const {site,config,credential}=await this.store.db.transaction(async tx=>{
      const site=await this.store.authorize(tx,actor,projectId,siteId);
      if (!site.available) throw notFound();
      const config=await this.store.configuration(tx.client,siteId);
      if (!config || config.authorization!=='configured') throw new SourceFailure('authorization');
      await requireOutgoingDomain(tx.client,new URL(site.baseUrl));
      return {site,config,credential:await this.store.credentials(tx.client,siteId)};
    });
    return this.providers.connect(site,config,credential,signal);
  }
}

export async function sourceProject(source:ProjectSource,id:string) {
  let cursor:string|null=null;
  do {
    const page=await findingProject(()=>source.projects(cursor));
    const match=page.items.find(project=>project.id===id);
    if (match) return match;
    if (page.next!==null && cursor===page.next) throw new SourceFailure('invalid-response');
    cursor=page.next;
  } while (cursor!==null);
  throw notFound();
}
