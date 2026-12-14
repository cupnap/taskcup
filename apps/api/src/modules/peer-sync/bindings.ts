import {Inject,Injectable} from '@nestjs/common';
import type {Actor,PeerSyncBindingInput} from '@taskcup/shared';
import {mayQueueRemoteKey} from './remote-scope';
import {notFound,PeerSyncStore} from './sync-store';

@Injectable()
export class PeerBindings {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  add(actor:Actor,projectId:string,siteId:string,input:PeerSyncBindingInput) {
    return this.store.db.transaction(async tx=>{
      const admitted=await this.store.admitBinding(tx,actor,projectId,siteId,input);
      if (input.remoteKey && !mayQueueRemoteKey(admitted.config,admitted.site.provider,input.remoteKey)) throw notFound();
      return this.store.createBinding(tx,admitted,actor,input);
    });
  }
}
