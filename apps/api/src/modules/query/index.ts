import { ApiQuery } from '../../core/api-schema';
import { Controller, Get, Inject, Module, Req, UseFilters } from '@nestjs/common';
import { queryGlobalSearchSchema, queryPageSchema, querySearchSchema, querySuggestionSchema } from '@taskcup/shared';
import { parse, Require, type ActorRequest } from '../../core';
import { SavedFilters, SavedFiltersController } from './saved';
import { QueryExportController } from './export';
import { QueryExecution, QueryBusyFilter } from './execution';
import { QueryFields } from './fields';
import { JqlController } from './jql';
import { QueryService } from './search';
import { PluginPrecomputations, PluginQueryRetention } from './plugin-precomputations';
import {PluginQueryResolver} from './plugin-query-resolver';
import {SecretsModule} from '../secrets';
import { ClientSignal } from './signal';
import {QueryIndexWorker} from './index-language';
import { FilterSubscriptionsController, OwnedFilterSubscriptionsController } from './subscription-controller';
import { FilterSubscriptionSettingsController } from './subscription-settings';
import { FilterSubscriptionMail } from './subscription-mail';
import { FilterSubscriptionRunRetention, FilterSubscriptionWorker } from './subscription-worker';
import { FilterSubscriptions } from './subscriptions';
import './checklist';
import './compact-backfill';
import './comment-backfills';
import './subscription-backfill';

const countQuery = queryPageSchema.pick({ q: true }).strict();

@UseFilters(QueryBusyFilter)
@Controller('query')
@Require('query.search')
class QueryController {
  constructor(@Inject(QueryService) private readonly queries: QueryService, @Inject(SavedFilters) private readonly filters:SavedFilters) {}
  @Get('search')
  search(@Req() req: ActorRequest, @ApiQuery(querySearchSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    const page=parse(querySearchSchema,input);
    return this.queries.page(req.actor,page,signal,this.filters.reader(req.actor,page.filterId));
  }
  @Get('global')
  global(@Req() req: ActorRequest, @ApiQuery(queryGlobalSearchSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    return this.queries.global(req.actor, parse(queryGlobalSearchSchema, input).text, signal);
  }
  @Get('count')
  count(@Req() req: ActorRequest, @ApiQuery(countQuery) input: unknown, @ClientSignal() signal: AbortSignal) {
    return this.queries.count(req.actor, parse(countQuery, input).q, signal);
  }
  @Get('suggestions')
  suggestions(@Req() req: ActorRequest, @ApiQuery(querySuggestionSchema) input: unknown, @ClientSignal() signal: AbortSignal) {
    const { field, prefix, quoted, q, ...page } = parse(querySuggestionSchema, input);
    return this.queries.suggestions(req.actor, field, prefix, page, signal, quoted, q);
  }
}
@Module({
  imports: [SecretsModule],
  controllers: [QueryController, SavedFiltersController, QueryExportController, JqlController, PluginPrecomputations, FilterSubscriptionsController,
    OwnedFilterSubscriptionsController, FilterSubscriptionSettingsController],
  providers: [QueryService, QueryExecution, QueryFields, SavedFilters, QueryIndexWorker, PluginQueryRetention, PluginQueryResolver, FilterSubscriptions,
    FilterSubscriptionMail, FilterSubscriptionWorker, FilterSubscriptionRunRetention],
  exports: [QueryService, QueryExecution, SavedFilters],
})
export class featureModule {}
export { QueryService, QueryExecution, SavedFilters, QueryBusyFilter, ClientSignal };
export type { BoardFilterRows } from './search';
export { gadgetSlots } from './admission';
export { gadgetLockTimeout } from './execution';
export { canDelegateBoardFilter } from './search';
export { readableFilterSharing, readableSharing, requireShare, sharingProject } from './saved';
export { registerQuerySearchSource } from './fulltext';
export {queryLanguage} from './errors';
export {queryIndexWork} from './index-language';
export { guestSearchRoster, guestSearchText } from './guest-search';
export {inactiveUsers, issueKeyFunctions} from './issue-and-project-functions';
export {issueCreatorBackfill, queryCreatorSql} from './creator';
export { selectIssueColumns, queryMatchOrder, selectProjection, coreExportColumns } from './projection';
export { parseTql } from './parser';
export {
  bindQueryScope,
  hierarchyCompletionFunctions,
  hierarchySetFunctions,
  invalidateQueryFields,
  registerQueryField,
  registerQueryFieldProvider,
  registerQueryFieldPath,
  queryGroupMembers,
  wholeTablePass,
  type QueryFieldAudience,
  type QueryFieldCatalog,
  type QueryFieldProvider,
  type QueryFieldContext,
  type QueryFieldPredicate,
  type QueryMatchedValues,
  type QuerySetFunction,
  type QueryValueRule,
  type Field as QueryField,
} from './fields';

export {lockStoredQueryFields} from './stored-fields';
export {countedSprints} from './board-count-slices';
export {
  possibleStoredFieldReferences, registerStoredQueryDependencies, requireNoStoredFieldUses, storedFieldUses, visibleFieldUses,
} from './field-dependencies';
export {queryMembersSql, registerQueryMembersSource} from './members';
export type {BoardRulePredicate} from './search';

export {readPlanCount, readPlanPage} from './search-page';
