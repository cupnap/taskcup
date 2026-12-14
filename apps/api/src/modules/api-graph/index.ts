import {Controller,Get,Header,HttpCode,Inject,Module,Post,Req,UseFilters} from '@nestjs/common';
import {graphRequestSchema,graphResultSchema,graphSchemaResponse} from '@taskcup/shared';
import {parse,ReadOnly,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiResponse} from '../../core/api-schema';
import {EstimateReadWork,ReadQuotaResults} from '../../core/api-admission';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as ProjectsModule} from '../projects';
import {ClientSignal,QueryBusyFilter,featureModule as QueryModule} from '../query';
import {featureModule as TeamsModule} from '../teams';
import {featureModule as VcsModule} from '../vcs';
import {GraphData} from './data';
import {graphOperation,runGraphOperation} from './operation';
import {schemaText} from './schema';

const graphWork=()=>EstimateReadWork(req=>Math.floor(graphOperation(req,()=>parse(graphRequestSchema,req.body)).work/16));
const graphResults=()=>ReadQuotaResults((result:Awaited<ReturnType<typeof runGraphOperation>>)=>
  Object.values(result.data ?? {}).filter(value=>value!==null && typeof value==='object'));
function resolveGraph(graph:GraphData,req:ActorRequest,body:unknown,signal:AbortSignal) {
  const operation=graphOperation(req,()=>parse(graphRequestSchema,body));
  return runGraphOperation(graph,req.actor,operation,signal);
}

@Controller('graphql')
@Require('api-graph.read')
@UseFilters(QueryBusyFilter)
class GraphController {
  constructor(@Inject(GraphData) private readonly graph:GraphData) {}

  @Post()
  @ReadOnly()
  @graphWork()
  @graphResults()
  @Header('Cache-Control','private, no-store')
  @HttpCode(200)
  @ApiResponse(graphResultSchema)
  @ApiAdditionalResponse(400,401,403,422,429)
  query(@Req() req:ActorRequest,@ApiBody(graphRequestSchema) body:unknown,@ClientSignal() signal:AbortSignal) {
    return resolveGraph(this.graph,req,body,signal);
  }

  @Get('schema')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(graphSchemaResponse)
  schema() {
    return {schema:schemaText};
  }
}

@Controller('work-graph')
@Require('api-graph.read')
@UseFilters(QueryBusyFilter)
class WorkGraphController {
  constructor(@Inject(GraphData) private readonly graph:GraphData) {}

  @Post('graphql')
  @ReadOnly()
  @graphWork()
  @graphResults()
  @Header('Cache-Control','private, no-store')
  @HttpCode(200)
  @ApiResponse(graphResultSchema)
  @ApiAdditionalResponse(400,401,403,422,429)
  traverse(@Req() req:ActorRequest,@ApiBody(graphRequestSchema) body:unknown,@ClientSignal() signal:AbortSignal) {
    return resolveGraph(this.graph,req,body,signal);
  }
}

@Module({
  imports:[IssuesModule,ProjectsModule,QueryModule,TeamsModule,VcsModule],
  controllers:[GraphController,WorkGraphController],
  providers:[GraphData],
})
export class featureModule {}
