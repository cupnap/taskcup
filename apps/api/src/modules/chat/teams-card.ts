import {issueKeySchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse} from '../../core';
import {taskcupIssueKey,taskcupIssueUrl,type ChatAction} from './bot';
import {chatCopy} from './locale';
import {teamsText} from './teams-protocol';
import type {ChatOutboundMessage} from './transport';

const commands=z.discriminatedUnion('taskcupAction',[
  z.object({taskcupAction:z.literal('assign'),key:issueKeySchema}),
  z.object({taskcupAction:z.literal('transition'),key:issueKeySchema,status:teamsText.trim().min(1).max(200)}),
  z.object({taskcupAction:z.literal('comment'),key:issueKeySchema,body:teamsText.trim().min(1).max(20_000)}),
]);
export function teamsCardAction(value:unknown):ChatAction|null {
  if (!value || typeof value!=='object' || !('taskcupAction' in value)) return null;
  const action=parse(commands,value);
  switch (action.taskcupAction) {
    case 'assign': return {kind:'assign',key:action.key,assigneeId:'me'};
    case 'transition': return {kind:'transition',key:action.key,statusId:action.status};
    case 'comment': return {kind:'comment',key:action.key,body:action.body};
  }
}
const adaptiveSchema='https://adaptivecards.io/schemas/adaptive-card.json';
export function teamsIssueAttachment(message:ChatOutboundMessage) {
  const key=message.url && taskcupIssueKey(message.url);
  if (!key || !message.url) return null;
  const text=chatCopy(message.language);
  function edit(taskcupAction:'transition'|'comment',title:string,id:string,label:string,maxLength:number) {
    return {type:'Action.ShowCard',title,card:{
      type:'AdaptiveCard',
      body:[{type:'Input.Text',id,label,isRequired:true,errorMessage:label,isMultiline:id==='body',maxLength}],
      actions:[{type:'Action.Submit',title:text.save,data:{taskcupAction,key}}],
    }};
  }
  return {contentType:'application/vnd.microsoft.card.adaptive',content:{
    $schema:adaptiveSchema,type:'AdaptiveCard',version:'1.3',
    actions:[
      {type:'Action.OpenUrl',title:text.open,url:taskcupIssueUrl(key)},
      {type:'Action.Submit',title:text.assign,data:{taskcupAction:'assign',key},associatedInputs:'none'},
      edit('transition',text.transition,'status',text.status,200),
      edit('comment',text.comment,'body',text.body,20_000),
    ],
  }};
}
