import {Controller,Get,Header,HttpCode,Inject,Post} from '@nestjs/common';
import {chatDeliveryRetrySchema,chatDeliverySchema,idSchema,pageResultSchema,pageSchema,type ChatDeliveryItem} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,Database,parse,Require,UnscopedParams,wakeWorkOnCommit} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {chatDeliveryWork} from './delivery-queue';
import {chatMissing} from './directory';

const empty=z.object({}).strict();
const retryable=`d.state='uncertain' AND i.provider='teams' AND i.disabled_at IS NULL
  AND d.created_at>statement_timestamp()-CASE WHEN d.kind='reply' THEN interval '5 minutes' ELSE interval '7 days' END`;
const deliverySource=`FROM chat_deliveries d JOIN chat_conversations c ON c.id=d.conversation_id
  JOIN chat_installations i ON i.id=c.installation_id`;

@Controller('admin/chat/deliveries')
@Require('chat.admin')
export class ChatDeliveryJournal {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Get()
  @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(chatDeliverySchema))
  async list(@ApiQuery(pageSchema) query:unknown) {
    const result=await queryPage<Omit<ChatDeliveryItem,'createdAt'> & {createdAt:Date}>(this.db,{
      sql:`SELECT d.id,i.provider,d.state,d.created_at AS "createdAt",
        d.attempt_count AS attempts,(${retryable}) AS retryable ${deliverySource}`,
    },parse(pageSchema,query),{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
    return {...result,items:result.items.map(item=>({...item,createdAt:item.createdAt.toISOString()}))};
  }

  @Post(':chatDeliveryId/retry')
  @UnscopedParams('chatDeliveryId')
  @HttpCode(204)
  @Header('Cache-Control','no-store')
  @ApiResponse(z.void())
  @ApiAdditionalResponse(409)
  async retry(@ApiParam('chatDeliveryId',idSchema) input:unknown,@ApiBody(chatDeliveryRetrySchema) body:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const id=parse(idSchema,input);
    const {allowDuplicate}=parse(chatDeliveryRetrySchema,body);
    await this.db.transaction(async ({client})=>{
      const {rows:[job]}=await client.query<{retryable:boolean}>(
        `SELECT (${retryable}) AS retryable ${deliverySource} WHERE d.id=$1 FOR UPDATE OF d`,[id]);
      if (!job) throw chatMissing();
      if (!job.retryable) throw new ApiError(409,'CHAT_NOT_RETRYABLE','This chat delivery cannot be retried');
      if (!allowDuplicate) throw new ApiError(409,'CHAT_DUPLICATE_RISK','Teams may have already accepted this message');
      await client.query(`UPDATE chat_deliveries SET state='queued',available_at=clock_timestamp(),
        attempt_count=0,lease=NULL WHERE id=$1`,[id]);
      wakeWorkOnCommit(client,chatDeliveryWork);
      return {id};
    });
  }
}
