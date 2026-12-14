import {ApiError} from '../../core';
import type {ChatConversation,ChatInstallationRecord} from './directory';
import type {AppLocale} from '@taskcup/shared';

export type ChatOutboundContent = {text:string;url?:string;language?:AppLocale};
export type ChatOutboundMessage = ChatOutboundContent & {deliveryId:string};

export interface ChatTransport {
  send(app:ChatInstallationRecord,conversation:ChatConversation,message:ChatOutboundMessage,signal:AbortSignal,beforeSend?:()=>Promise<void>):Promise<void>;
  members(app:ChatInstallationRecord,conversation:ChatConversation,signal:AbortSignal):Promise<string[]|null>;
}

export const CHAT_TRANSPORTS=Symbol('chat.transports');

export class ChatRateLimitError extends ApiError {
  constructor(readonly retryAfter:number) {
    super(502,'CHAT_RATE_LIMIT','The chat provider is temporarily rate limited');
  }
}

export class ChatRateDeferredError extends ChatRateLimitError {}

export function retryAfterSeconds(value:string|string[]|undefined) {
  if (typeof value!=='string') return 1;
  const header=value.trim();
  if (/^\d{1,12}$/.test(header)) return Math.max(1,Number(header));
  const date=Date.parse(header);
  return Number.isFinite(date) ? Math.max(1,Math.ceil((date-Date.now())/1000)) : 1;
}
