import type {TestContext} from 'node:test';
import type {sourceWritebackProviders} from '@taskcup/shared';
import * as asana from './project-source-asana';
import * as azure from './project-source-azure-devops';
import * as clickup from './project-source-clickup';
import * as github from './project-source-github';
import * as gitlab from './project-source-gitlab';
import * as linear from './project-source-linear';
import * as monday from './project-source-monday';
import * as redmine from './project-source-redmine';
import * as trello from './project-source-trello';
import * as yt from './project-source-youtrack';

export const revised='Recounted shipment';
const later='2025-02-05T10:00:00.000Z';
const removed='2025-02-06T10:00:00.000Z';

// One issue with details on every source, with an edit and a removal of its first comment.
export async function detailFixture(t:TestContext,provider:typeof sourceWritebackProviders[number]) {
  switch (provider) {
    case 'asana':{
      const {base,state}=await asana.asanaProjectFixture(t);
      state.tasks[0]={...state.tasks[0]};
      return [base,asana.project.gid,'fixture-token',()=>{
        Object.assign(state.stories[0]!,{text:revised,html_text:'<body>'+revised+'</body>',is_edited:true});
        state.tasks[0]!.modified_at=later;
      },()=>{state.stories=[];state.tasks[0]!.modified_at=removed;}] as const;
    }
    case 'azure-devops':{
      const {base,state}=await azure.azureDevOpsFixture(t);
      const fields=state.items.find(i=>i.id===102)!.fields;
      return [base,azure.azureProject.id,azure.token,()=>{
        Object.assign(state.comments[0]!,{text:revised,version:2,modifiedDate:later});
        fields['System.ChangedDate']=later;
      },()=>{state.comments.shift();fields['System.CommentCount']=1;fields['System.ChangedDate']=removed;}] as const;
    }
    case 'clickup':{
      const {origin,state}=await clickup.clickUpFixture(t);
      return [origin,clickup.remoteProject,clickup.token,()=>{
        Object.assign(state.comments[0]!,{comment:[{text:revised}],comment_text:revised});
        state.updated=Date.parse(later);
      },()=>{state.comments=[];state.updated=Date.parse(removed);}] as const;
    }
    case 'github':{
      const {api,state}=await github.githubFixture(t);
      const comments=state.comments.get(2)!,issue=state.drafts.find(i=>i.number===2)!;
      return [api,github.project.id,github.token,()=>{
        Object.assign(comments[0]!,{body:revised,updated_at:later});
        issue.updated=later;
      },()=>{comments.shift();issue.comments=1;issue.updated=removed;}] as const;
    }
    case 'gitlab':{
      const {base,state}=await gitlab.gitlabProjectFixture(t);
      return [base,gitlab.sourceProject.id,'gitlab-read-api',()=>{
        Object.assign(state.data.notes[0]!,{body:revised,updated_at:later});
        state.issues[0]!.updated_at=later;
      },()=>{state.data.notes.shift();Object.assign(state.issues[0]!,{user_notes_count:1,updated_at:removed});}] as const;
    }
    case 'linear':{
      const {state}=await linear.linearFixture(t);
      const issue=state.nodes.get('issue-1')!;
      return ['https://linear.app/acme',linear.team.id,linear.token,()=>{
        Object.assign(issue.comments[0]!,{body:revised,updatedAt:later});
        issue.updatedAt=later;
      },()=>{issue.comments=[];issue.updatedAt=removed;}] as const;
    }
    case 'monday':{
      const {base,state}=await monday.mondayFixture(t);
      return [base,monday.board.id,'monday-fixture',()=>{
        Object.assign(state.updates[0]!,{body:'<p>'+revised+'</p>',text_body:revised,updated_at:later});
      },()=>{state.updates=[];}] as const;
    }
    case 'redmine':{
      const {base,state}=await redmine.redmineFixture(t);
      return [base,redmine.sourceProject.id,'fixture-key',()=>{
        state.edits.set(101,{journals:[{...redmine.publicNote,notes:revised,updated_on:later},redmine.privateNote]});
        state.updated=later;
      },()=>{state.edits.set(101,{journals:[redmine.privateNote]});state.updated=removed;}] as const;
    }
    case 'trello':{
      const {origin,state,touch}=await trello.trelloFixture(t);
      const card=state.cards[0]!,comments=state.comments.get(card.id)!;
      return [origin,trello.board.id,trello.token,()=>{
        comments[0]!.data.text=revised;
        touch(card.id,{},later);
      },()=>{comments.shift();touch(card.id,{badges:{...card.badges,comments:0}},removed);}] as const;
    }
    case 'youtrack':{
      const bytes=Buffer.from('abc'),file=yt.attachment('74-1','count.txt',bytes,yt.day(2));
      const issue=yt.youtrackIssue(1,{commentsCount:1,attachments:[file]});
      const comments=[yt.comment('4-1','Counted',yt.day(3))];
      const base=await yt.youtrackFixture(t,{issues:[issue],comments:new Map([[issue.id,comments]]),
        attachments:new Map([[issue.id,[file]]]),files:new Map([[file.id,bytes]]),sprintIssues:[],status:200,calls:[],
        workItems:new Map([[issue.id,[yt.workItem('140-1',15,yt.day(4),'Stock')]]])});
      return [base,yt.project.id,'perm:warehouse.reader',()=>{
        Object.assign(comments[0]!,{text:revised,textPreview:revised,updated:yt.day(8)});
        issue.updated=yt.day(8);
      },()=>{comments.shift();issue.commentsCount=0;issue.updated=yt.day(9);}] as const;
    }
  }
}
