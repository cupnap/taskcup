import {requireSiteFeature} from '../../core/site-settings';
import {Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Param, Post, Put, Req} from '@nestjs/common';
import {taskcupNumber,
  idSchema, issueFlagInputSchema, issueFlagStateSchema, issueVotesSchema, pageSchema,
  type Actor, type IssuePerson, type IssueSummary, type IssueVotes,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {emptyRestQuery,restPageInput,restPageQuery,RestV3} from '../../core/rest-api';
import {IssueActivity, IssueScopeErrors, type IssueConnection} from '../issues';
import {IssueExtras} from './service';

const emptyBody = z.object({}).strict().optional();
const emptyQuery = z.object({}).strict();

@Injectable()
export class IssueVoting {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueExtras) private readonly extras: IssueExtras,
  ) {}

  private async voteState(
    actor: Actor, issue: IssueSummary, client: IssueConnection, page: z.output<typeof pageSchema>,
  ): Promise<IssueVotes> {
    const {rows: [state]} = await client.query<Pick<IssueVotes, 'count' | 'voted'>>(
      `SELECT coalesce(votes_count, (SELECT count(*)::int FROM issue_votes WHERE issue_id=$1)) AS count,
        EXISTS (SELECT 1 FROM issue_votes WHERE issue_id=$1 AND user_id=$2) AS voted FROM issues WHERE id=$1`,
      [issue.id, actor.id],
    );
    const scope = {issueId: issue.id, projectId: issue.projectId};
    if (!(await this.access.can(actor, 'issue-extras.watchers.view', scope, client, 'read')))
      return {...state!, voters: []};
    const people = await this.access.issuePeople(scope, client);
    const {items, nextCursor} = await queryPage<IssuePerson>(this.db, {
      sql: `SELECT p.id,p.name FROM (${people.sql}) p
        JOIN issue_votes v ON v.user_id=p.id AND v.issue_id=$${people.values.length + 1}`,
      values: [...people.values, issue.id],
    }, page, byName, client);
    return {...state!, voters: items, ...(nextCursor && {nextCursor})};
  }

  read(actor:Actor, key:string|{id:string}, page:z.output<typeof pageSchema>) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return this.voteState(actor, await this.extras.read(actor, key, client), client, page);
    });
  }

  setVote(actor: Actor, key: string | {id:string}, voted: boolean) {
    return this.extras.change(actor, key, 'issue-extras.vote', async (tx, issue) => {
      if (issue.resolvedAt !== null || issue.resolution)
        throw new ApiError(409, 'ISSUE_VOTING_CLOSED', 'Voting is closed on resolved issues');
      if (voted && issue.authorId === actor.id)
        throw new ApiError(403, 'FORBIDDEN', 'The reporter cannot vote for their own issue');
      if (voted) await requireSiteFeature(tx.client, 'voting');
      const {rowCount} = await tx.client.query(voted
        ? 'INSERT INTO issue_votes (issue_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM issue_votes WHERE issue_id=$1 AND user_id=$2',
      [issue.id, actor.id]);
      if (rowCount) tx.publish({type: 'issue-extras.vote.changed', payload: {projectId: issue.projectId, issueId: issue.id}});
      return this.voteState(actor, issue, tx.client, {limit: 50});
    });
  }

}

@Controller('issues/:issueKey')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssueParticipationController {
  constructor(
    @Inject(IssueVoting) private readonly voting:IssueVoting,
    @Inject(IssueExtras) private readonly extras:IssueExtras,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
  ) {}

  @Get('votes')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(issueVotesSchema)
  votes(@Req() {actor}: ActorRequest, @Param('issueKey') key: string, @ApiQuery(pageSchema) input: unknown) {
    return this.voting.read(actor,key,parse(pageSchema,input));
  }

  @Put('votes')
  @Require('issue-extras.vote', 'issueKey')
  @ApiAdditionalResponse(409)
  @ApiResponse(issueVotesSchema)
  addVote(
    @Req() {actor}: ActorRequest, @Param('issueKey') key: string,
    @ApiQuery(emptyQuery) query: unknown, @ApiBody(emptyBody) input: unknown,
  ) {
    parse(emptyQuery, query);
    parse(emptyBody, input);
    return this.voting.setVote(actor, key, true);
  }

  @Delete('votes')
  @Require('issue-extras.vote', 'issueKey')
  @ApiAdditionalResponse(409)
  @ApiResponse(issueVotesSchema)
  removeVote(
    @Req() {actor}: ActorRequest, @Param('issueKey') key: string,
    @ApiQuery(emptyQuery) query: unknown, @ApiBody(emptyBody) input: unknown,
  ) {
    parse(emptyQuery, query);
    parse(emptyBody, input);
    return this.voting.setVote(actor, key, false);
  }

  private flag(actor: Actor, key: string, flagged: boolean, comment?: string) {
    return this.extras.change(actor, key, 'issue-extras.flag', async (tx, issue) => {
      const {rowCount} = await tx.client.query('UPDATE issues SET flagged=$2 WHERE id=$1 AND flagged<>$2', [issue.id, flagged]);
      if (comment !== undefined) {
        const inserted = await tx.client.query(
          `INSERT INTO issue_flag_comments(issue_id,author_id,body_hash)
           VALUES($1,$2,sha256(convert_to($3,'UTF8'))) ON CONFLICT DO NOTHING`,
          [issue.id, actor.id, comment],
        );
        if (inserted.rowCount)
          await this.activity.addCommentToIssue(tx, actor, {issueId: issue.id, projectId: issue.projectId}, comment);
      }
      if (rowCount) {
        if (!flagged) await tx.client.query('DELETE FROM issue_flag_comments WHERE issue_id=$1', [issue.id]);
        await this.extras.recordFields(tx, issue, actor, [{field: 'flagged', before: !flagged, after: flagged}]);
      }
      return {flagged};
    });
  }

  @Put('flag')
  @Require('issue-extras.flag', 'issueKey')
  @ApiResponse(issueFlagStateSchema)
  addFlag(
    @Req() {actor}: ActorRequest, @Param('issueKey') key: string,
    @ApiQuery(emptyQuery) query: unknown, @ApiBody(issueFlagInputSchema) input: unknown,
  ) {
    parse(emptyQuery, query);
    return this.flag(actor, key, true, parse(issueFlagInputSchema, input).comment);
  }

  @Delete('flag')
  @Require('issue-extras.flag', 'issueKey')
  @ApiResponse(issueFlagStateSchema)
  removeFlag(
    @Req() {actor}: ActorRequest, @Param('issueKey') key: string,
    @ApiQuery(emptyQuery) query: unknown, @ApiBody(emptyBody) input: unknown,
  ) {
    parse(emptyQuery, query);
    parse(emptyBody, input);
    return this.flag(actor, key, false);
  }
}

const restVotes = z.object({
  votes:taskcupNumber().int().nonnegative(),hasVoted:z.boolean(),
  voters:z.array(z.object({accountId:idSchema,displayName:z.string()})),nextPageToken:z.string().optional(),
}).strict();

@RestV3('issue/:issueIdOrKey/votes')
@IssueScopeErrors()
export class RestIssueVotesController {
  constructor(@Inject(IssueVoting) private readonly voting:IssueVoting) {}

  @Get()
  @Require('issue.view','issueIdOrKey')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(restVotes)
  async read(@Req() req:ActorRequest,@ApiQuery(restPageQuery) query:unknown) {
    const page = restPageInput(parse(restPageQuery,query));
    const {count,voted,voters,nextCursor} = await this.voting.read(req.actor,{id:req.scope!.issueId!},page);
    return {votes:count,hasVoted:voted,voters:voters.map(({id,name})=>({accountId:id,displayName:name})),
      ...(nextCursor && {nextPageToken:nextCursor})};
  }

  @Post()
  @Require('issue-extras.vote','issueIdOrKey')
  @HttpCode(204)
  async add(@Req() req:ActorRequest,@ApiBody(emptyBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    parse(emptyBody,body);
    await this.voting.setVote(req.actor,{id:req.scope!.issueId!},true);
  }

  @Delete()
  @Require('issue-extras.vote','issueIdOrKey')
  @HttpCode(204)
  async remove(@Req() req:ActorRequest,@ApiBody(emptyBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    parse(emptyBody,body);
    await this.voting.setVote(req.actor,{id:req.scope!.issueId!},false);
  }
}
