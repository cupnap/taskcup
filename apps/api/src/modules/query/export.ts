import {ApiQuery, ApiResponse} from '../../core/api-schema';
import {Controller, Get, Inject, Req, UseFilters} from '@nestjs/common';
import {queryExportPolicyInput, queryExportPolicySchema} from '@taskcup/shared';
import {parse, Require, type ActorRequest} from '../../core';
import {QueryBusyFilter} from './execution';
import {QueryService} from './search';
import {SavedFilters} from './saved';
import {ClientSignal} from './signal';

@UseFilters(QueryBusyFilter)
@Controller('query')
@Require('query.search')
export class QueryExportController {
  constructor(@Inject(QueryService) private readonly search: QueryService, @Inject(SavedFilters) private readonly filters: SavedFilters) {}

  @Get('export-policy')
  @ApiResponse(queryExportPolicySchema)
  policy(@Req() req: ActorRequest, @ApiQuery(queryExportPolicyInput) query: unknown, @ClientSignal() signal: AbortSignal) {
    const {q, filterId} = parse(queryExportPolicyInput, query);
    return this.search.exportSnapshot(req.actor, this.filters.exportSource(req.actor, q, filterId),
      (client, plan, _catalog, reader) => this.search.exportPolicy(client, reader, plan),
      signal, this.filters.reader(req.actor, filterId));
  }
}
