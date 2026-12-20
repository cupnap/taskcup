import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourcePatch,type SourceProject,type WritableField} from '../project-source';
import {query,read,trelloId,trelloTime,type TrelloClient} from './trello-http';
import {attachmentFields,attachmentShape,cardLinks,cardResponse,checklistShape,titleOverflows,trelloDueDay} from './trello-project-cards';
import {trelloFrame} from './trello-project-text';
import {dueTime,framedMarkdown,replyFields,shiftedDue,writtenText} from './writeback-text';

export const trelloWritableFields:readonly WritableField[]=['title','description','dueDate'];
const permission=z.object({idModel:z.string().max(64),modelType:z.string().max(64),read:z.boolean(),write:z.boolean()});
const tokenShape=z.object({idMember:trelloId,permissions:z.array(permission).max(10000)});
const boardShape=z.object({id:trelloId,idOrganization:trelloId.nullish(),
  memberships:z.array(z.object({idMember:trelloId,memberType:z.string().max(32)})).max(100000).optional()});
const cardShape=z.object({id:trelloId,name:z.string().max(16384),desc:z.string().max(1_000_000),idBoard:trelloId,due:trelloTime.nullable(),
  attachments:z.array(attachmentShape).max(10000),checklists:z.array(checklistShape).max(1000)});
const cardQuery={fields:'id,name,desc,idBoard,due',attachments:'true',attachment_fields:attachmentFields,checklists:'all'};

// https://developer.atlassian.com/cloud/trello/rest/api-group-tokens/ lists what the token may write: the board, its
// workspace or every model ('*'). https://developer.atlassian.com/cloud/trello/rest/api-group-boards/ marks observers,
// who cannot edit cards whatever the token allows.
export async function checkTrelloWriteAccess(client:TrelloClient,project:SourceProject) {
  const board=read(trelloId,project.id);
  const token=read(tokenShape,await client.tokenPermissions());
  const row=read(boardShape,await client.json('/boards/'+board+query({fields:'idOrganization,memberships'})));
  if (row.id!==board) throw new SourceFailure('invalid-response');
  const models=new Set(['*',board,...row.idOrganization?[row.idOrganization]:[]]);
  const role=row.memberships?.find(entry=>entry.idMember===token.idMember)?.memberType;
  if (!token.permissions.some(entry=>entry.write && models.has(entry.idModel)) || role==='observer') throw new SourceFailure('write-denied');
}

// https://developer.atlassian.com/cloud/trello/rest/api-group-cards/#api-cards-id-put takes the fields as a JSON body.
// Checklists and link attachments shown after the description are separate Trello records and are never written into desc.
export async function writeTrelloCard(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch) {
  const id=read(trelloId,issue.id);
  const card=patch.description || patch.dueDate!==undefined
    ?read(cardShape,await cardResponse(client,project,'/cards/'+id+query(cardQuery))):undefined;
  if (card && (card.id!==id || card.idBoard!==project.id)) throw new SourceFailure('unavailable');
  const frame=card && trelloFrame(titleOverflows(card.name)?card.name:null,card.checklists,cardLinks(card.attachments));
  const body={...patch.title!==undefined&&{name:patch.title},
    ...patch.description&&frame&&{desc:framedMarkdown(patch.description,frame.head,frame.tail)},
    ...patch.dueDate!==undefined&&{due:patch.dueDate===null?null:card?.due?shiftedDue(card.due,trelloDueDay(card.due),patch.dueDate):dueTime(null,patch.dueDate)}};
  if (!Object.keys(body).length) return;
  const reply=replyFields(await client.write(project.id,'/cards/'+id,body));
  return {title:writtenText(body.name,reply.name),description:writtenText(body.desc,reply.desc)};
}
