import {Controller,Get,Inject,MiddlewareConsumer,Module,RequestMethod,type NestModule} from '@nestjs/common';
import {mcpGroupSchema} from '@taskcup/shared';
import {z} from 'zod';
import {Require} from '../../core';
import {ApiResponse} from '../../core/api-schema';
import {McpAdminController,McpConnectionController,McpSettingsService} from './settings';
import {McpOrigin,McpAdmission} from './admission';
import {McpCatalog,MCP_TOOLS} from './catalog';
import {IssueToolsModule,IssueTools} from './issue-tools';
import {EntityToolsModule,EntityTools} from './entity-tools';
import {TeamToolsModule,TeamTools} from './team-tools';
import {WorklogToolsModule,WorklogTools} from './worklog-tools';
import {ProfileToolsModule,ProfileTools} from './profile-tools';
import {AgentToolsModule,AgentTools} from './agent-tools';
import {TeamworkToolsModule,TeamworkTools} from './teamwork-tools';
import {McpTransport} from './transport';

@Controller('admin/mcp/tools') @Require('mcp.manage')
class McpInventory {
  constructor(@Inject(McpCatalog) private readonly catalog:McpCatalog){}
  @Get() @ApiResponse(z.object({items:z.array(z.object({name:z.string(),group:mcpGroupSchema}))}))
  list(){return this.catalog.inventory();}
}

@Module({imports:[IssueToolsModule,EntityToolsModule,WorklogToolsModule,TeamToolsModule,ProfileToolsModule,AgentToolsModule,TeamworkToolsModule],controllers:[McpInventory,McpAdminController,McpConnectionController,McpTransport],providers:[
  McpSettingsService,McpOrigin,McpAdmission,McpCatalog,
  {provide:MCP_TOOLS,inject:[IssueTools,EntityTools,WorklogTools,TeamTools,ProfileTools,AgentTools,TeamworkTools],
    useFactory:(issues:IssueTools,entities:EntityTools,worklogs:WorklogTools,teams:TeamTools,profile:ProfileTools,agents:AgentTools,teamwork:TeamworkTools)=>
      [...issues.tools,...entities.tools,...worklogs.tools,...teams.tools,...profile.tools,...agents.tools,...teamwork.tools]},
]})
export class featureModule implements NestModule {
  configure(consumer:MiddlewareConsumer){consumer.apply(McpOrigin).forRoutes({path:'mcp',method:RequestMethod.ALL});}
}
export {IssueTools,IssueToolsModule} from './issue-tools';
