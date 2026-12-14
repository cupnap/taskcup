import { taskcupRecord, taskcupNumber } from '@taskcup/shared';
import {createHmac,timingSafeEqual} from 'node:crypto';
import type {Request} from 'express';
import {z} from 'zod';
import {ApiError,parse} from '../../core';

export const slackApp=z.string().regex(/^A[A-Z0-9]{2,32}$/);
export const slackTeam=z.string().regex(/^T[A-Z0-9]{2,32}$/);
export const slackUser=z.string().regex(/^[UW][A-Z0-9]{2,32}$/);
export const slackChannel=z.string().regex(/^[CDG][A-Z0-9]{2,32}$/);
const opaque=z.string().min(1).max(400).regex(/^[A-Za-z0-9._=-]+$/);
const shortLabel=z.string().max(120).regex(/^[^\0]*$/);
const commandText=z.string().max(8192).regex(/^[^\0]*$/);
export const slackCommand=z.object({
  team_id:slackTeam,channel_id:slackChannel,channel_name:shortLabel.optional(),user_id:slackUser,
  command:z.literal('/taskcup'),text:commandText,api_app_id:slackApp,trigger_id:opaque,
});
export const requestFormSchema=taskcupRecord(z.string(),z.string());
export const requestJsonSchema=taskcupRecord(z.string(),z.unknown());
export const urlChallenge=z.object({type:z.literal('url_verification'),challenge:z.string().min(1).max(300)});
export const slackEvent=z.object({
  type:z.literal('event_callback'),team_id:slackTeam,api_app_id:slackApp,
  event:z.object({type:z.string().min(1).max(120)}).passthrough(),
  event_id:z.string().regex(/^Ev[A-Za-z0-9]{1,64}$/),
  event_time:taskcupNumber().int().min(0).max(253_402_300_799),
});
export const slackTokensRevoked=z.object({
  tokens:z.object({bot:z.array(slackUser).max(1000).optional(),oauth:z.array(slackUser).max(1000).optional()}),
});
export const slackLinkEvent=z.object({
  type:z.literal('link_shared'),channel:slackChannel.or(z.literal('COMPOSER')),user:slackUser,
  is_bot_user_member:z.boolean().optional(),is_unfurl_refresh:z.boolean().optional(),
  message_ts:opaque,unfurl_id:opaque.optional(),source:z.enum(['composer','conversations_history']).optional(),
  user_locale:z.string().max(35).nullish(),
  links:z.array(z.object({url:z.string().max(2048)})).max(50),
});
export type SlackLinkEvent=z.infer<typeof slackLinkEvent>;

const team=z.object({id:slackTeam});
const actor=z.object({id:slackUser,team_id:slackTeam.optional()});
export const createShortcut='taskcup_create_issue';
export const createView='taskcup_create_issue_v1';
const formValue=(max:number)=>z.object({value:z.string().max(max).regex(/^[^\0]*$/).nullable()});
const actionMetadata={team,user:actor,api_app_id:slackApp.optional()};
const openIssueAction='taskcup_open_issue';
export const slackInteraction=z.discriminatedUnion('type',[
  z.object({
    ...actionMetadata,type:z.literal('block_actions'),
    actions:z.tuple([z.object({type:z.literal('button'),action_id:z.literal(openIssueAction)})]),
  }),
  z.object({
    ...actionMetadata,type:z.literal('message_action'),callback_id:z.literal(createShortcut),trigger_id:opaque,
    channel:z.object({id:slackChannel}),message:z.object({text:z.string().max(40_000).regex(/^[^\0]*$/).optional()}),
  }),
  z.object({
    ...actionMetadata,type:z.literal('view_submission'),view:z.object({
      id:z.string().regex(/^V[A-Z0-9]{2,64}$/),callback_id:z.literal(createView),
      private_metadata:z.string().max(500),
      state:z.object({values:z.object({
        project:z.object({value:formValue(10)}),title:z.object({value:formValue(255)}),
        description:z.object({value:formValue(3000)}),
      })}),
    }),
  }),
]);
export const slackModalMetadata=z.object({user:slackUser,channel:slackChannel}).strict();

export const slackPlain=(text:string)=>({type:'plain_text' as const,text});
export const slackSection=(text:string)=>({type:'section' as const,text:slackPlain(text)});
export const slackButton=(url:string)=>({type:'button' as const,action_id:openIssueAction,text:slackPlain('Taskcup'),url});

function invalidSignature() {
  return new ApiError(401,'CHAT_SLACK_SIGNATURE','Slack request signature is invalid or expired');
}
export function verifiedSlackBody(req:Request,body:unknown,secret:string) {
  const signature=req.get('x-slack-signature')??'';
  const stamp=req.get('x-slack-request-timestamp')??'';
  if (!Buffer.isBuffer(body)|| !/^v0=[0-9a-f]{64}$/.test(signature)|| !/^\d{1,12}$/.test(stamp)||
    Math.abs(Math.floor(Date.now()/1000)-Number(stamp))>300) throw invalidSignature();
  const digest=createHmac('sha256',secret).update('v0:'+stamp+':').update(body).digest();
  if (!timingSafeEqual(digest,Buffer.from(signature.slice(3),'hex'))) throw invalidSignature();
  return body.toString('utf8');
}

export function slackJson(value:string):unknown {
  try { return JSON.parse(value) as unknown; }
  catch { throw new ApiError(400,'INVALID_INPUT','Invalid Slack JSON'); }
}

export function slackForm(value:string) {
  const params=new URLSearchParams(value);
  const fields=Object.fromEntries(params);
  if (params.size!==Object.keys(fields).length) throw new ApiError(400,'INVALID_INPUT','Invalid Slack form');
  return parse(requestFormSchema,fields);
}
