import {Inject, Injectable} from '@nestjs/common';
import type {Actor,ChatChannel,ChatSubscription,ChatSubscriptionInput} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database} from '../../core';
import {queryPage} from '../../core/pagination';
import {lockStoredQueryFields,possibleStoredFieldReferences,QueryService,registerStoredQueryDependencies} from '../query';
import {chatMissing} from './directory';

type Page={limit:number;cursor?:string};
const destinationColumns='c.id,c.name,i.provider,i.name AS "installationName"';
const subscriptions=`
  SELECT s.id,s.query,s.events,c.id AS "channelId",
    jsonb_build_object('id',c.id,'name',c.name,'provider',i.provider,'installationName',i.name) AS channel
  FROM chat_subscriptions s JOIN chat_conversations c ON c.id=s.conversation_id
  JOIN chat_installations i ON i.id=c.installation_id`;

@Injectable()
export class ChatSubscriptions {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(QueryService) private readonly queries:QueryService) {}

  list(projectId:string,page:Page) {
    return queryPage<ChatSubscription>(this.db,{
      sql:subscriptions+' WHERE s.project_id=$1',values:[projectId],
    },page,{keys:[],id:{column:'id'}});
  }

  channels(projectId:string,page:Page) {
    return queryPage<ChatChannel>(this.db,{
      sql:'SELECT '+destinationColumns+` FROM chat_conversations c JOIN chat_installations i ON i.id=c.installation_id
        JOIN chat_project_channels p ON p.conversation_id=c.id
        WHERE p.project_id=$1 AND c.external_user IS NULL AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL`,values:[projectId],
    },page,{keys:[{column:'name'}],id:{column:'id'}});
  }

  private async target(client:PoolClient,id:string,projectId:string) {
    const {rows:[target]}=await client.query<ChatChannel>('SELECT '+destinationColumns+`
      FROM chat_conversations c JOIN chat_installations i ON i.id=c.installation_id
      JOIN chat_project_channels p ON p.conversation_id=c.id
      WHERE c.id=$1 AND p.project_id=$2 AND c.external_user IS NULL AND i.tenant_id IS NOT NULL AND i.disabled_at IS NULL FOR KEY SHARE OF c`,[id,projectId]);
    if (!target) throw chatMissing();
    return target;
  }

  save(actor:Actor,projectId:string,input:ChatSubscriptionInput,id?:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.requireProject(actor,'chat.manage',projectId,client);
      const channel=await this.target(client,input.channelId,projectId);
      if (input.query) await lockStoredQueryFields(client,await this.queries.validateInTransaction(client,actor,input.query));
      const {rows:[row]}=id ? await client.query<{id:string}>(`
        UPDATE chat_subscriptions SET query=$3,events=$4
        WHERE id=$1 AND project_id=$2 AND conversation_id=$5 RETURNING id`,
      [id,projectId,input.query,input.events,channel.id]) : await client.query<{id:string}>(`
        INSERT INTO chat_subscriptions(project_id,conversation_id,owner_id,query,events)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [projectId,channel.id,actor.id,input.query,input.events]);
      if (!row) {
        if (id) throw chatMissing();
        throw new ApiError(409,'CHAT_EXISTS','The channel already has a subscription for this project');
      }
      tx.publish({type:'chat.subscription.changed',payload:{id:row.id,projectId,operation:id?'update':'create'}});
      return {...input,id:row.id,channel};
    });
  }

  remove(actor:Actor,projectId:string,id:string) {
    return this.db.transaction(async tx=>{
      await this.access.requireProject(actor,'chat.manage',projectId,tx.client);
      if (!(await tx.client.query('DELETE FROM chat_subscriptions WHERE id=$1 AND project_id=$2',[id,projectId])).rowCount) throw chatMissing();
      tx.publish({type:'chat.subscription.changed',payload:{id,projectId,operation:'delete'}});
    });
  }
}

registerStoredQueryDependencies('chat-subscription', async ({access,actor,bind,read}) => {
  const projects = access.accessibleProjects(actor,'chat.manage','read');
  const visibleProjects = bind(projects.sql,projects.values);
  return read(`SELECT s.id,c.name,ARRAY[s.query] AS queries,s.project_id AS "projectId",
    s.project_id IN (SELECT id FROM (${visibleProjects}) allowed) AS readable
    FROM chat_subscriptions s JOIN chat_conversations c ON c.id=s.conversation_id
    WHERE ${possibleStoredFieldReferences('s.query')}`);
});
