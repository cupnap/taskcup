import {Inject,Injectable} from '@nestjs/common';
import {
  type Actor,type IssueComment,type RichDocument,
} from '@taskcup/shared';
import {AccessService,ApiError,Database,resourceNotFound} from '../../core';
import {verifyRestRevision} from '../../core/rest-api';
import {readEditorRenderer} from '../editor';
import {IssueActivity,IssueReader,Issues,IssueTransitions} from '../issues';
import {
  commentView,createdIssueView,expansions,issueLink,issuePatch,issueView,selectFields,transitionView,writeDocument,type ApiVersion,
} from './presentation';
import type {JiraWriteFields} from './schemas';

type Target = {issueId:string;projectId:string};
type CommentQuery = {
  startAt:number;maxResults:number;nextPageToken?:string;orderBy?:'created'|'+created'|'-created';
};

@Injectable()
export class JiraIssuesService {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueTransitions) private readonly transitions:IssueTransitions,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
  ) {}

  async detail(actor:Actor,version:ApiVersion,target:Target,input:{fields?:string[];expand?:string}) {
    const issue = await this.reader.view(actor,{id:target.issueId},false);
    const {rows:[project]} = await this.db.pool.query<{id:string;key:string;name:string}>(
      'SELECT id,key,name FROM projects WHERE id=$1',[issue.projectId],
    );
    if (!project) throw resourceNotFound();
    return {revision:issue.updatedAt,
      issue:issueView(version,{...issue,project,resolution:issue.resolution ?? null},selectFields(input.fields,true),expansions(input.expand))};
  }

  async create(actor:Actor,version:ApiVersion,project:{id:string}|{key:string},fields:JiraWriteFields) {
    const {rows:[row]} = 'id' in project
      ? await this.db.pool.query<{id:string}>('SELECT id FROM projects WHERE id=$1',[project.id])
      : await this.db.pool.query<{id:string}>('SELECT id FROM projects WHERE key=$1',[project.key]);
    if (!row) throw resourceNotFound();
    await this.access.requireProject(actor,'issue.create',row.id,undefined,undefined,'write');
    const patch = await this.issueFields(version,fields,row.id);
    const created = await this.issues.create(actor,row.id,patch,{liveToken:true});
    if (!('id' in created)) return {key:created.key,self:issueLink(version,created.key)};
    return createdIssueView(version,created.id,created.key);
  }

  async edit(actor:Actor,version:ApiVersion,target:Target,fields:JiraWriteFields,match?:string) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    verifyRestRevision(match,issue.updatedAt);
    const patch = await this.issueFields(version,fields,issue.projectId,issue.descriptionVersion);
    await this.issues.update(actor,{id:issue.id},patch,{expectedRevision:{updatedAt:issue.updatedAt},projectId:issue.projectId});
  }

  async remove(actor:Actor,target:Target,deleteSubtasks:boolean,match?:string) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    verifyRestRevision(match,issue.updatedAt);
    await this.issues.remove(actor,{id:issue.id,projectId:issue.projectId},{projectId:issue.projectId,updatedAt:issue.updatedAt,deleteSubtasks});
  }

  async availableTransitions(actor:Actor,target:Target,input:{expand?:string;transitionId?:string}) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    const choices = await this.transitions.forIssue(actor,issue.key,{includeWorkflowMetadata:true});
    const includeFields=expansions(input.expand).has('transitions.fields');
    return {transitions:choices.filter(choice=>!input.transitionId || choice.id===input.transitionId)
      .map(choice=>transitionView(choice,includeFields))};
  }

  async transition(actor:Actor,version:ApiVersion,target:Target,statusId:string,fields:JiraWriteFields,match?:string) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    verifyRestRevision(match,issue.updatedAt);
    if (issue.statusId===statusId) throw new ApiError(409,'ISSUE_TRANSITION_UNAVAILABLE','This transition is unavailable');
    const patch = await this.issueFields(version,fields,issue.projectId,issue.descriptionVersion);
    await this.transitions.transition({id:issue.id},statusId,actor,patch,{updatedAt:issue.updatedAt,statusId:issue.statusId});
  }

  private async issueFields(version:ApiVersion,fields:JiraWriteFields,projectId:string,revision?:number) {
    const patch = issuePatch(fields);
    if (fields.description===undefined) return patch;
    const description = await this.text(version,fields.description ?? (version===2?'':{version:1,type:'doc',content:[]}),projectId,'description');
    return {...patch,description,...(revision!==undefined && {descriptionVersion:revision})};
  }

  private async text(version:ApiVersion,body:string|RichDocument,projectId:string,field:'description'|'comment') {
    if (version===2 && typeof body==='string' && await readEditorRenderer(this.db.pool,projectId,field)==='plain') return body;
    return writeDocument(version,body);
  }

  async comments(actor:Actor,version:ApiVersion,target:Target,input:CommentQuery) {
    const {startAt,maxResults,nextPageToken,orderBy} = input;
    const inputPage = {limit:Math.max(1,maxResults),cursor:nextPageToken,order:orderBy==='-created' ? 'newest' : 'oldest'} as const;
    const page = await this.activity.comments(actor,{id:target.issueId,projectId:target.projectId},inputPage,
      {count:true,legacyStartAt:nextPageToken ? undefined : startAt,orderWithoutPins:true});
    return {startAt,maxResults,total:page.total,comments:page.items.slice(0,maxResults).map(row=>commentView(version,row)),
      ...(maxResults>0 && page.nextCursor && {nextPageToken:page.nextCursor})};
  }

  async comment(actor:Actor,version:ApiVersion,target:Target,id:string) {
    const issue = await this.reader.findReadable(actor,{id:target.issueId});
    return commentView(version,await this.activity.comment(actor,issue.key,id));
  }

  async addComment(actor:Actor,version:ApiVersion,target:Target,body:IssueComment['bodyDocument']|string) {
    const input = await this.text(version,body,target.projectId,'comment');
    const comment = await this.activity.addComment(actor,{id:target.issueId,projectId:target.projectId},{body:input},undefined,{});
    return commentView(version,comment);
  }

  async editComment(actor:Actor,version:ApiVersion,target:Target,id:string,input:{body:IssueComment['bodyDocument']|string;version?:number},match?:string) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    const saved = await this.activity.comment(actor,issue.key,id);
    verifyRestRevision(match,saved.version);
    const body = await this.text(version,input.body,issue.projectId,'comment');
    const comment = await this.activity.editRestComment(actor,{id:issue.id,projectId:issue.projectId},id,body,undefined,{},input.version ?? saved.version);
    return commentView(version,comment);
  }

  async deleteComment(actor:Actor,target:Target,id:string,match?:string) {
    const issue = await this.reader.find(actor,{id:target.issueId});
    const saved = await this.activity.comment(actor,issue.key,id);
    verifyRestRevision(match,saved.version);
    await this.activity.removeComment(actor,{id:issue.id,projectId:issue.projectId},id,true,saved.version);
  }
}
