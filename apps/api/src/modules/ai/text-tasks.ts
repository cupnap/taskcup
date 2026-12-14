import {Inject,Injectable} from '@nestjs/common';
import {aiOutputSchema,documentToText,type Action,type Actor,type AiGenerationFeature,type AiJobInput} from '@taskcup/shared';
import {AccessService,ApiError} from '../../core';
import {IssueActivity,IssueReader,presentText} from '../issues';
import {QueryService} from '../query';
import {ReleaseDetails} from '../releases';
import type {AiConnection} from './settings';
import {AiTasks,aiBadResult,aiNotFound,aiTextResult,type AiContextAccess,type AiTask} from './tasks';

type Input<F extends AiGenerationFeature> = Extract<AiJobInput,{feature:F}>;

const descriptionModes={
  draft:'Draft a structured work item description. Use the available facts to describe the goal, scope and acceptance criteria.',
  rewrite:'Rewrite the description for clarity and structure. Keep all material requirements and constraints.',
  concise:'Shorten the description while preserving the goal, requirements and constraints.',
  formal:'Rewrite the description in a professional, formal tone while preserving its meaning.',
  casual:'Rewrite the description in a clear, conversational tone while preserving its meaning.',
  proofread:'Correct spelling, grammar and punctuation while preserving the meaning and structure.',
} satisfies Record<Input<'description'>['mode'],string>;

const tqlInstructions=[
  'Translate the request into one Task Query Language (TQL) query. Return only the query, as plain text.',
  'Use TQL predicates, never SQL SELECT or any data modification. Combine predicates with AND, OR or NOT.',
  'Common fields include project, key, summary, description, text, status, statusCategory, type, priority, assignee, reporter, labels, created, updated and due.',
  'Use =, !=, IN, NOT IN, IS EMPTY and IS NOT EMPTY as appropriate, and the tilde operator for text matching.',
  'Quote names containing spaces. Keep known field names, keys and values in their original form.',
  'For example: assignee = currentUser() AND statusCategory != done ORDER BY updated DESC',
].join(' ');

function content(feature:Extract<AiGenerationFeature,'description'|'summary'|'definition'|'releaseNotes'>,
  instructions:string,context:unknown,access:AiContextAccess):AiTask {
  return {access,context,instructions:instructions+' Return plain text.',
    output:text=>aiTextResult(feature,text)};
}

function missingAsResource(error:unknown):never {
  if (error instanceof ApiError && error.getStatus()===404) throw aiNotFound();
  throw error;
}

function excerpt(text:string,limit:number) {
  const short=text.slice(0,limit);
  return /[\uD800-\uDBFF]$/.test(short)?short.slice(0,-1):short;
}

function plainDescription(issue:Awaited<ReturnType<IssueReader['find']>>) {
  return excerpt(documentToText(presentText(issue.stored,issue.key).document),12000);
}

@Injectable()
export class AiTextTasks {
  constructor(
    @Inject(AiTasks) tasks:AiTasks,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly issues:IssueReader,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(QueryService) private readonly queries:QueryService,
    @Inject(ReleaseDetails) private readonly releases:ReleaseDetails,
  ) {
    tasks.register('description',(actor,input,client)=>this.description(actor,input,client));
    tasks.register('summary',(actor,input,client)=>this.summary(actor,input,client));
    tasks.register('tql',(actor,input,client)=>this.tql(actor,input,client));
    tasks.register('breakdown',(actor,input,client)=>this.breakdown(actor,input,client));
    tasks.register('definition',(actor,input,client)=>this.definition(actor,input,client));
    tasks.register('releaseNotes',(actor,input,client)=>this.releaseNotes(actor,input,client));
  }

  private async issue(actor:Actor,key:string,client:AiConnection,permission?:Extract<Action,'issue.create'|'issue.edit'>) {
    try {
      const issue=await this.issues.find(actor,{key},client);
      const target={projectId:issue.projectId,issueId:issue.id};
      if (permission) await this.access.requireProject(actor,permission,issue.projectId,client,
        permission==='issue.edit'?issue.id:undefined,'write');
      return {issue,target};
    } catch (error) { missingAsResource(error); }
  }

  private async description(actor:Actor,input:Input<'description'>,client:AiConnection) {
    const {issue,target}=await this.issue(actor,input.issueKey,client,'issue.edit');
    return content('description',descriptionModes[input.mode],{
      title:issue.title,description:input.draft??plainDescription(issue),
    },{target});
  }

  private async summary(actor:Actor,input:Input<'summary'>,client:AiConnection) {
    const {issue,target}=await this.issue(actor,input.issueKey,client);
    const page=await this.activity.commentDocuments(actor,issue.key,24,client);
    const comments=page.items.map(({document})=>documentToText(document)).reverse();
    return content('summary',
      'Summarize the work item and its discussion. Identify decisions, blockers and next steps where supported by the source.',{
        title:issue.title,description:plainDescription(issue),status:issue.status.name,
        comments:comments.map(comment=>excerpt(comment,1000)),
        commentsTruncated:page.nextCursor!==null || comments.some(comment=>comment.length>1000),
      },{target,commentIds:page.items.map(({id})=>id)});
  }

  private async definition(actor:Actor,input:Input<'definition'>,client:AiConnection) {
    const context=input.issueKey?await this.issue(actor,input.issueKey,client):null;
    return content('definition',
      'Explain the supplied term in the context of software teamwork. If the term is ambiguous, state what the available context supports.',{
        term:input.term,...(context && {title:context.issue.title,description:plainDescription(context.issue)}),
      },{target:context?.target??null});
  }

  private async breakdown(actor:Actor,input:Input<'breakdown'>,client:AiConnection):Promise<AiTask> {
    const {issue,target}=await this.issue(actor,input.issueKey,client,'issue.create');
    return {
      access:{target},context:{title:issue.title,description:plainDescription(issue),type:issue.type.name},
      instructions:'Suggest a manageable breakdown of this item into up to twelve actionable work items. '+
        'Return only a JSON array of objects with title and description strings. Do not include other fields or formatting.',
      output:async text=>{
        let items:unknown;
        try { items=JSON.parse(text) as unknown; } catch { throw aiBadResult(); }
        const result=aiOutputSchema.safeParse({feature:'breakdown',items});
        if (!result.success) throw aiBadResult();
        return result.data;
      },
    };
  }

  private async tql(actor:Actor,input:Input<'tql'>,client:AiConnection):Promise<AiTask> {
    if (!await this.access.can(actor,'query.search',{},client,'read'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    return {
      access:{target:null},context:{request:input.prompt},instructions:tqlInstructions,
      output:async (text,viewer)=>{
        const result=aiOutputSchema.safeParse({feature:'tql',query:text});
        if (!result.success || result.data.feature!=='tql') throw aiBadResult();
        try {
          await this.queries.validateGenerated(viewer,result.data.query);
        } catch (error) {
          if (error instanceof ApiError && error.getStatus()===400) throw aiBadResult();
          throw error;
        }
        return result.data;
      },
    };
  }

  private async releaseNotes(actor:Actor,input:Input<'releaseNotes'>,client:AiConnection) {
    try {
      const {context,issueIds}=await this.releases.notesContext(actor,input.projectId,input.versionId,client);
      return content('releaseNotes',
        'Draft release notes for this version. Group related changes by user impact, distinguish planned work from completed fixes '+
        'using the supplied statuses and mention when the supplied fix list is partial.',
        context,{target:{projectId:input.projectId},issueIds});
    } catch (error) { missingAsResource(error); }
  }
}
