import {randomUUID} from 'node:crypto';
import {Inject,Injectable} from '@nestjs/common';
import type {Actor,AiChatAction,AiChatPage,AiChatPrompt,AiChatRow,AiChatTurn} from '@taskcup/shared';
import type {Response} from 'express';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {withWorkflowChecks} from '../../core/workflow-checks';
import {AiConfiguration,AiJobs,aiDisabled,aiNotFound,type AiConnection} from '../ai';
import {IssueReader} from '../issues';
import {IssueTools} from '../mcp';
import {accountSessionProof} from '../sessions';
import {chatProposalPermission} from './context';

type TurnRow=Omit<AiChatRow,'createdAt'> & {createdAt:Date};
type RecordRow=TurnRow & Pick<AiChatTurn,'decision'|'resultKeys'>;
const columns='t.id,t.conversation_id AS "conversationId",t.created_at AS "createdAt"';
const belongs=`t.owner_id=$1 AND (t.credential_token_id=$2::uuid OR ($2 IS NULL AND t.credential_token_id IS NULL))
  AND j.expires_at>statement_timestamp()`;
const joined='FROM ai_chat_turns t JOIN ai_jobs j ON j.id=t.id';
const order={keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
const present=({createdAt,...row}:RecordRow|TurnRow)=>({...row,createdAt:createdAt.toISOString()});
const conflict=()=>new ApiError(409,'CHAT_PROPOSAL_UNAVAILABLE','This proposal is no longer available');

@Injectable()
export class Chat {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(AiJobs) private readonly jobs:AiJobs,
    @Inject(AiConfiguration) private readonly config:AiConfiguration,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(IssueTools) private readonly tools:IssueTools,
  ) {}

  async ask(actor:Actor,input:AiChatPrompt):Promise<AiChatTurn> {
    const previous=input.conversationId ? await this.last(actor,input.conversationId) : null;
    const conversationId=previous?.conversationId??randomUUID();
    let row:TurnRow|undefined;
    const job=await this.jobs.create(actor,{...input,feature:'chat',conversationId,previousTurnId:previous?.id},async ({client},queued)=>{
      const {rows:[item]}=await client.query<TurnRow>(`INSERT INTO ai_chat_turns AS t(id,owner_id,conversation_id,credential_token_id)
        VALUES($1,$2,$3,$4) RETURNING ${columns}`,[queued.id,actor.id,conversationId,actor.token?.id??null]);
      row=item;
    });
    return {id:job.id,conversationId,createdAt:row!.createdAt.toISOString(),prompt:input.prompt,decision:null,resultKeys:[],job};
  }

  private async last(actor:Actor,conversationId:string) {
    const {rows:[previous]}=await this.db.pool.query<TurnRow>(`SELECT ${columns} ${joined} WHERE ${belongs} AND t.conversation_id=$3
      ORDER BY t.created_at DESC,t.id DESC LIMIT 1`,[actor.id,actor.token?.id??null,conversationId]);
    if (!previous) throw aiNotFound();
    return previous;
  }

  async history(actor:Actor,page:AiChatPage) {
    const {items,nextCursor}=await queryPage<TurnRow>(this.db,{
      sql:`SELECT ${columns} ${joined} WHERE ${belongs} AND ($3::uuid IS NULL OR t.conversation_id=$3)`,
      values:[actor.id,actor.token?.id??null,page.conversationId??null],
      cursorContext:JSON.stringify(['ai.chat',actor.id,actor.token?.id??null,page.conversationId??null]),
    },page,order);
    return {items:items.map(present),nextCursor};
  }

  private async turn(actor:Actor,id:string,client:AiConnection,lock=false) {
    const {rows:[row]}=await client.query<RecordRow>(`SELECT ${columns},t.decision,t.result_keys AS "resultKeys"
      ${joined} WHERE ${belongs} AND t.id=$3 ${lock?'FOR UPDATE OF t':''}`,[actor.id,actor.token?.id??null,id]);
    if (!row) throw aiNotFound();
    return {...row,createdAt:row.createdAt.toISOString()};
  }

  read(actor:Actor,id:string):Promise<AiChatTurn> {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const row=await this.turn(actor,id,client);
      const {input,job}=await this.jobs.ownedJob(actor,id,'chat',client);
      const resultKeys:string[]=[];
      if (job.output && row.resultKeys.length) {
        for (const key of row.resultKeys) {
          try {
            await this.reader.findReadable(actor,{key},client);
            resultKeys.push(key);
          } catch (error) {
            if (!(error instanceof ApiError) || error.getStatus()!==404) throw error;
          }
        }
      }
      return {...row,resultKeys,prompt:input?.feature==='chat'?input.prompt:null,job};
    });
  }

  admitConfirmation(actor:Actor,id:string,response?:Response) {
    return this.access.apiAdmission.acquireIssueWrite(async()=>{
      if (!this.config.allows(await this.config.config(),'chat')) throw aiDisabled();
      const {decision:previous,job}=await this.read(actor,id);
      if (previous || job.output?.feature!=='chat' || !job.output.action) throw conflict();
      const {targetId,targetProjectId,proposal}=job.output.action;
      await this.access.requireProject(actor,chatProposalPermission(proposal.type),targetProjectId,undefined,targetId??undefined,'write');
      return targetId;
    },response);
  }

  decide(actor:Actor,id:string,decision:NonNullable<AiChatTurn['decision']>):Promise<AiChatTurn> {
    return withWorkflowChecks(this.db,()=>this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      if (actor.token) await requireLiveMutationToken(client,actor);
      else if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
      const enabled=this.config.allows(await this.config.config(client,true),'chat');
      if (!enabled && decision==='confirm') throw aiDisabled();
      const {input,job}=await this.jobs.ownedJob(actor,id,'chat',client,true);
      const turn=await this.turn(actor,id,client,true);
      if (turn.decision || job.output?.feature!=='chat' || !job.output.action) throw conflict();
      const resultKeys=decision==='confirm' ? [await this.apply(tx,actor,job.output.action)] : [];
      await client.query('UPDATE ai_chat_turns SET decision=$2,result_keys=$3 WHERE id=$1',[id,decision,resultKeys]);
      return {...turn,decision,resultKeys,prompt:input?.feature==='chat'?input.prompt:null,job};
    }));
  }

  private async apply(tx:Transaction,actor:Actor,action:AiChatAction) {
    const {proposal,targetId,targetProjectId,issueVersion}=action;
    const {client}=tx;
    await this.access.requireProject(actor,chatProposalPermission(proposal.type),targetProjectId,client,targetId??undefined,'write');
    await requireLiveMutationToken(client,actor,targetProjectId);
    if (proposal.type==='create') {
      const result=await this.tools.createIssue(actor,targetProjectId,{
        title:proposal.title,description:proposal.description,
      },tx);
      return result.key;
    }
    if (!targetId || !issueVersion) throw conflict();
    const selector={id:targetId};
    const target=await this.reader.find(actor,selector,client,proposal.type==='comment');
    if (target.projectId!==targetProjectId || target.key!==proposal.issueKey) throw conflict();
    if (proposal.type==='comment') {
      await this.tools.addComment(actor,selector,{body:proposal.body},tx);
      return target.key;
    }
    const patch=proposal.type==='transition' ? {statusId:proposal.statusId} :
      {...(proposal.title && {title:proposal.title}),
        ...(proposal.description && {description:proposal.description,descriptionVersion:target.descriptionVersion})};
    return (await this.tools.editIssue(actor,selector,patch,issueVersion)).key;
  }
}
