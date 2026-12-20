import {Controller, Get, Header, HttpCode, Inject, Post, Req, UseFilters} from '@nestjs/common';
import {
  jqlAutocompleteQuery, jqlAutocompleteResult, jqlConvertBody, jqlConvertResult, jqlMatchBody, jqlMatchResult, jqlParseBody, jqlParseQuery,
  jqlParseResult, jqlReferenceBody, jqlReferenceQuery, jqlReferenceResult, jqlSanitizeBody, jqlSanitizeResult,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, ReadOnly, Require, type ActorRequest} from '../../core';
import {ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {invalid} from './errors';
import {QueryBusyFilter} from './execution';
import {queryFieldAt} from './fields';
import {convertUsers, readablePeople, sanitizerActors, sanitizeQuery, validateJqlProjects} from './jql-references';
import {parsedStructure, searchError} from './jql-text';
import {parseTql} from './parser';
import {queryFieldOperators, QueryService} from './search';
import {ClientSignal} from './signal';

const reservedWords = [
  'after','and','asc','before','by','changed','desc','during','empty','first','from','in','is',
  'last','not','nulls','on','or','order','to','was',
];
const scalarFunctions = /^(currentuser|currentlogin|lastlogin|now|startof\w+|endof\w+)\(/i;

@Controller('query/jql')
@Require('query.search')
@UseFilters(QueryBusyFilter)
export class JqlController {
  constructor(
    @Inject(QueryService) private readonly queries: QueryService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Database) private readonly db: Database,
  ) {}

  @Post('parse')
  @ReadOnly()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlParseResult)
  parseQueries(@Req() req: ActorRequest, @ApiBody(jqlParseBody) input: unknown,
    @ApiQuery(jqlParseQuery) params: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    const {queries} = parse(jqlParseBody,input);
    const {validation} = parse(jqlParseQuery,params);
    return this.queries.timed(req.actor, async (client,catalog) => {
      const entries: ReturnType<typeof jqlParseResult.parse>['queries'] = [];
      for (const query of queries) {
        try {
          const ast = parseTql(query);
          const structure = parsedStructure(query,ast);
          if (validation !== 'none') {
            try {
              await this.queries.validateWithCatalog(client,req.actor,catalog,query);
              await validateJqlProjects(client,this.access,req.actor,query,ast,catalog);
            } catch (error) {
              const {message,reason} = searchError(error);
              if (validation === 'warn' && reason === 'unknownValue') entries.push({query,structure,warnings:[message]});
              else entries.push({query,errors:[message]});
              continue;
            }
          }
          entries.push({query,structure});
        } catch (error) {
          entries.push({query,errors:[searchError(error).message]});
        }
      }
      return {queries:entries};
    }, 'interactive', signal);
  }

  @Post('match')
  @ReadOnly()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlMatchResult)
  matchIssues(@Req() req: ActorRequest, @ApiBody(jqlMatchBody) input: unknown,
    @ApiQuery(jqlReferenceQuery) params: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    parse(jqlReferenceQuery,params);
    const {issueIds,jqls} = parse(jqlMatchBody,input);
    return this.queries.matchIssues(req.actor,issueIds,jqls,signal);
  }

  @Get('autocompletedata')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlReferenceResult)
  fieldReference(@Req() req: ActorRequest, @ApiQuery(jqlReferenceQuery) input: unknown, @ClientSignal() signal: AbortSignal) {
    parse(jqlReferenceQuery,input);
    return this.reference(req,undefined,false,signal);
  }

  @Post('autocompletedata')
  @ReadOnly()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlReferenceResult)
  scopedFieldReference(@Req() req: ActorRequest, @ApiBody(jqlReferenceBody) input: unknown,
    @ApiQuery(jqlReferenceQuery) params: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    parse(jqlReferenceQuery,params);
    const {projectIds,includeCollapsedFields} = parse(jqlReferenceBody,input);
    return this.reference(req,projectIds,includeCollapsedFields,signal);
  }

  private async reference(req: ActorRequest, projectIds: string[] | undefined, collapsed: boolean, signal: AbortSignal) {
    const {catalog,functions,labels} = await this.queries.referenceData(req.actor,projectIds,signal);
    const fields = [...catalog.values()].filter(field => !field.quoted || !field.closed);
    return {
      visibleFieldNames: fields.flatMap(field => {
        if (field.quoted && !collapsed && fields.some(candidate => candidate.label === field.name && candidate.name.startsWith('cf['))) return [];
        const orderable = field.sort !== false && (field.kind !== 'search' || !!field.sort);
        const auto = !!field.suggestions || (field.kind !== 'search' && field.kind !== 'date' && field.kind !== 'number');
        return [{
          value: field.quoted ? JSON.stringify(field.name) : field.name,
          displayName: field.label ?? labels.get(field.name) ?? field.name,
          ...(field.name.startsWith('cf[') && {cfid:field.name}),
          searchable: 'true', orderable: String(orderable), auto: String(auto),
          operators: queryFieldOperators(field).flatMap(operator => operator === 'WAS'
            ? ['was','was not','was in','was not in'] : [operator.toLowerCase()]),
          types: [field.kind],
        }];
      }),
      visibleFunctionNames: [...new Set([...functions,...fields.flatMap(field => field.functions ?? [])])].map(value => ({
        value, displayName: value, isList: String(!scalarFunctions.test(value)),
      })),
      jqlReservedWords: reservedWords,
    };
  }

  @Get('autocompletedata/suggestions')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlAutocompleteResult)
  autocomplete(@Req() req: ActorRequest, @ApiQuery(jqlAutocompleteQuery) input: unknown, @ClientSignal() signal: AbortSignal) {
    const {fieldName, fieldValue, predicateName, predicateValue, maxResults, cursor} = parse(jqlAutocompleteQuery,input);
    const page = {limit:maxResults,cursor};
    const prefix = fieldValue ?? predicateValue ?? '';
    const quoted = (fieldName.startsWith('"') && fieldName.endsWith('"')) ||
      (fieldName.startsWith("'") && fieldName.endsWith("'"));
    return this.queries.timed(req.actor, async (client,catalog,reader,audience) => {
      const parsed = quoted && parseTql(fieldName + ' IS EMPTY').where;
      const name = parsed && parsed.kind === 'predicate' ? parsed.field.text : fieldName;
      if (!name && !predicateName) return {results:[],nextCursor:null};
      const field = queryFieldAt(catalog,name,quoted || undefined);
      if (!field) invalid(name,0,!predicateName && name.toLowerCase() === 'sprint' ? 'sprintUnavailable' : 'unknownField',name);
      if (predicateName && !field.history) invalid(name,0,'noHistory');
      if (predicateName === 'BY' && !reader.anonymous) {
        const values: unknown[] = [prefix];
        const {where} = readablePeople(this.access,reader,values);
        const result = await queryPage<{value: string; displayName: string}>(this.db,{
          sql: `SELECT u.id::text AS value,u.name AS "displayName" FROM users u
            WHERE strpos(lower(u.name),lower($1))>0 AND ${where}`,values,
        },page,{keys:[{column:'displayName'}],id:{column:'value'}},client);
        return {results:result.items,nextCursor:result.nextCursor};
      }
      if (predicateName && predicateName !== 'FROM' && predicateName !== 'TO') return {results:[],nextCursor:null};
      const suggestions = await this.queries.fieldSuggestions(client,reader,field,prefix,page,true,audience);
      return this.autocompleteResults(suggestions);
    }, 'interactive', signal);
  }

  private autocompleteResults(result: {values: string[]; options?: {value: string; label: string}[]; nextCursor: string | null}) {
    const options = result.options ?? result.values.map(value => ({value,label:value}));
    return {results:options.map(({value,label}) => ({value,displayName:label})),nextCursor:result.nextCursor};
  }

  @Post('pdcleaner')
  @ReadOnly()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlConvertResult)
  accountIds(@Req() req: ActorRequest, @ApiBody(jqlConvertBody) input: unknown,
    @ApiQuery(jqlReferenceQuery) params: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    parse(jqlReferenceQuery,params);
    const {queryStrings} = parse(jqlConvertBody,input);
    return this.queries.timed(req.actor,(client,catalog) => convertUsers(
      client,this.access,req.actor,catalog,queryStrings.map(query => ({query,ast:parseTql(query)})),
    ), 'interactive', signal);
  }

  @Post('sanitize')
  @Require('query.jql.sanitize')
  @ReadOnly()
  @HttpCode(200)
  @Header('Cache-Control','private, no-store')
  @ApiResponse(jqlSanitizeResult)
  sanitize(@Req() req: ActorRequest, @ApiBody(jqlSanitizeBody) input: unknown,
    @ApiQuery(jqlReferenceQuery) params: unknown, @ClientSignal() signal: AbortSignal,
  ) {
    parse(jqlReferenceQuery,params);
    const {queries} = parse(jqlSanitizeBody,input);
    return this.queries.timed(req.actor,async (client,catalog) => {
      if (!await this.access.can(req.actor,'query.jql.sanitize',undefined,client,'read'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      const actors = await sanitizerActors(client,queries.flatMap(({accountId}) => accountId ? [accountId] : []));
      const entries: ReturnType<typeof jqlSanitizeResult.parse>['queries'] = [];
      for (const {query,accountId} of queries) {
        const item = {initialQuery:query,...(accountId !== undefined && {accountId})};
        try {
          const ast = parseTql(query);
          const target = actors.get(accountId?.toLowerCase() ?? null);
          const sanitizedQuery = await sanitizeQuery(client,this.access,req.actor,target,query,ast,catalog);
          entries.push({...item,sanitizedQuery});
        } catch (error) {
          entries.push({...item,errors:{errorMessages:[searchError(error).message],errors:{}}});
        }
      }
      return {queries:entries};
    }, 'interactive', signal);
  }
}
