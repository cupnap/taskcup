import type {ProjectSource} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {TrelloClient} from './trello-http';
import {trelloBoardMembers,trelloBoards} from './trello-project-boards';
import {trelloCard,trelloCards} from './trello-project-cards';
import {trelloAttachment,trelloDetails,trelloHiddenComments} from './trello-project-details';
import {trelloEnvironment} from './trello-project-environment';
import {checkTrelloWriteAccess,trelloWritableFields,writeTrelloCard} from './trello-writeback';

// Trello offers no issue history, worklogs, restricted cards or issue links, so those capabilities stay undeclared.
// Board actions do not cover every card field, so catch-up rescans the board instead of following a cursor.
export async function connectTrelloProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  const client=TrelloClient.connect(store,site,credential,signal);
  return {
    capabilities:{changes:'rescan',webhooks:false,writeBack:'source',writableFields:trelloWritableFields,issueParticipants:true,
      environment:['statuses','types','fields']},
    accessUnmarked:async()=>true,
    environment:project=>trelloEnvironment(client,project),
    projects:()=>trelloBoards(client),
    issues:(project,cursor,context)=>trelloCards(client,project,cursor,context),
    changes:(project,cursor,context)=>trelloCards(client,project,cursor,context),
    readIssue:(project,issue,context)=>trelloCard(client,project,issue,context),
    details:(project,issue,kind,cursor)=>trelloDetails(client,project,issue,kind,cursor),
    hiddenDetailIds:async(project,issue,kind,ids)=>kind==='comment'?trelloHiddenComments(client,project,issue,ids):new Set(ids),
    people:project=>trelloBoardMembers(client,project),
    attachment:(project,issue,id,maxBytes)=>trelloAttachment(client,project,issue,id,maxBytes),
    checkWriteAccess:project=>checkTrelloWriteAccess(client,project),
    writeBack:(project,issue,patch)=>writeTrelloCard(client,project,issue,patch),
  };
}
