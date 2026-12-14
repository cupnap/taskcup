import {Controller,Get,Header,HttpCode,Inject,Injectable,Module,Post,Req,UseGuards,type CanActivate,type ExecutionContext} from '@nestjs/common';
import {aiChatDecisionSchema,aiChatHistorySchema,aiChatPageSchema,aiChatPromptSchema,aiChatTurnSchema,idSchema} from '@taskcup/shared';
import {parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {featureModule as AiModule} from '../ai';
import {featureModule as IssuesModule} from '../issues';
import {IssueToolsModule} from '../mcp';
import {Chat} from './chat';
import {ChatContext} from './context';

@Injectable()
class ChatDecisionBudget implements CanActivate {
  constructor(@Inject(Chat) private readonly chat:Chat) {}

  async canActivate(context:ExecutionContext) {
    const req=context.switchToHttp().getRequest<ActorRequest>();
    const {decision}=parse(aiChatDecisionSchema,req.body);
    if (decision==='confirm') await this.chat.admitConfirmation(req.actor,parse(idSchema,req.params.aiChatId),req.res);
    return true;
  }
}

@Controller('ai/chat')
@Require('ai.use')
class ChatController {
  constructor(@Inject(Chat) private readonly chat:Chat) {}

  @Get() @Header('Cache-Control','no-store') @ApiResponse(aiChatHistorySchema)
  history(@Req() req:ActorRequest,@ApiQuery(aiChatPageSchema) query:unknown) {
    return this.chat.history(req.actor,parse(aiChatPageSchema,query));
  }

  @Post() @HttpCode(202) @Header('Cache-Control','no-store') @ApiAdditionalResponse(404,409,429) @ApiResponse(aiChatTurnSchema)
  ask(@Req() req:ActorRequest,@ApiBody(aiChatPromptSchema) body:unknown) {
    return this.chat.ask(req.actor,parse(aiChatPromptSchema,body));
  }

  @Get(':aiChatId') @Header('Cache-Control','no-store') @UnscopedParams('aiChatId') @ApiAdditionalResponse(404) @ApiResponse(aiChatTurnSchema)
  turn(@Req() req:ActorRequest,@ApiParam('aiChatId',idSchema) id:unknown) {
    return this.chat.read(req.actor,parse(idSchema,id));
  }

  @Post(':aiChatId/decision') @HttpCode(200) @Header('Cache-Control','no-store') @UnscopedParams('aiChatId') @Require('ai-chat.review')
  @UseGuards(ChatDecisionBudget)
  @ApiAdditionalResponse(404,409,429) @ApiResponse(aiChatTurnSchema)
  decide(@Req() req:ActorRequest,@ApiParam('aiChatId',idSchema) id:unknown,@ApiBody(aiChatDecisionSchema) body:unknown) {
    return this.chat.decide(req.actor,parse(idSchema,id),parse(aiChatDecisionSchema,body).decision);
  }
}

@Module({imports:[AiModule,IssuesModule,IssueToolsModule],controllers:[ChatController],providers:[Chat,ChatContext,ChatDecisionBudget]})
export class featureModule {}
