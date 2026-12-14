import {taskcupPipeline,  taskcupNumber } from '@taskcup/shared';
import {Inject,Injectable} from '@nestjs/common';
import {z} from 'zod';
import {ApiError,Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import type {AiProviderSettings} from './settings';

const tokenCount=taskcupNumber().int().min(0).max(100000000);
const text=z.string().max(64000).refine(value=>value.trim().length>0);
const chat=z.object({role:z.literal('assistant').optional(),content:text});
const openai=z.object({
  choices:z.array(z.object({message:chat.extend({refusal:z.literal('').nullish()})})).min(1),
});
const anthropic=taskcupPipeline(taskcupPipeline(z.object({
  content:z.array(z.object({type:z.string(),text:z.string().optional()})),
  stop_reason:z.string().nullish(),
}).refine(value=>value.stop_reason!=='refusal')
  .transform(({content})=>content.filter(block=>block.type==='text').map(block=>block.text??'').join(''))).pipe(text));
const ollama=z.object({message:chat,done:z.literal(true)});
const vector=z.array(taskcupNumber().finite().min(-1000000).max(1000000)).min(1).max(4096)
  .refine(values=>values.some(value=>Math.abs(value)>=1e-12));
const openaiEmbeddings=z.object({
  data:z.array(z.object({index:taskcupNumber().int().nonnegative(),embedding:vector})),
});
const ollamaEmbeddings=z.object({embeddings:z.array(vector)});
export type AiMeter={inputTokens:number;outputTokens:number};
export const zeroMeter:AiMeter={inputTokens:0,outputTokens:0};
export type AiAnswer=AiMeter & {text:string};
export type AiChatRequest={parts:readonly string[];send(signal:AbortSignal):Promise<AiAnswer>};

export class AiProviderFailure extends Error {
  constructor(readonly retryable:boolean,readonly invalid=false,readonly retryAfter=0,
    readonly outcome?:{receipt:AiMeter}|{timeout:true}) { super('AI provider failed'); }
}

const invalidAnswer=(receipt:AiMeter)=>new AiProviderFailure(false,true,0,{receipt});
const record=(value:unknown)=>value && typeof value==='object' ? value as Record<string,unknown> : {};
const count=(value:unknown)=>tokenCount.safeParse(value).data??0;

function providerMeter(provider:AiProviderSettings['provider'], value:unknown, embedding:boolean):AiMeter {
  const reply=record(value);
  const usage=record(reply.usage);
  switch (provider) {
    case 'openai': return {inputTokens:count(usage.prompt_tokens),outputTokens:embedding?0:count(usage.completion_tokens)};
    case 'anthropic': return {
      inputTokens:count(usage.input_tokens)+count(usage.cache_read_input_tokens)+count(usage.cache_creation_input_tokens),
      outputTokens:count(usage.output_tokens),
    };
    case 'ollama': return {inputTokens:count(reply.prompt_eval_count),outputTokens:embedding?0:count(reply.eval_count)};
  }
}

function retryDelay(value:string|undefined) {
  if (!value) return 0;
  const seconds=/^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value)-Date.now())/1000);
  return Number.isFinite(seconds) ? Math.max(0,Math.min(3600,seconds)) : 0;
}

@Injectable()
export class AiProvider {
  private readonly outbound:ReturnType<typeof siteOutbound>;
  constructor(@Inject(Database) db:Database) { this.outbound=siteOutbound(db.pool); }

  private request<S extends z.ZodTypeAny>(config:AiProviderSettings,path:string,body:unknown,schema:S,embedding=false) {
    const headers:Record<string,string>={'content-type':'application/json',accept:'application/json'};
    if (config.provider==='anthropic') {
      headers['anthropic-version']='2023-06-01';
      if (config.apiKey) headers['x-api-key']=config.apiKey;
    } else if (config.apiKey) headers.authorization='Bearer '+config.apiKey;
    const endpoint=new URL(config.endpoint);
    const officialV1=endpoint.pathname==='/' &&
      ((config.provider==='anthropic' && endpoint.hostname==='api.anthropic.com') ||
       (config.provider==='openai' && endpoint.hostname==='api.openai.com'));
    const destination=config.endpoint+(officialV1?'/v1':'')+path;
    const payload=JSON.stringify(body);
    return {
      parts:[config.model,destination,config.apiKey,payload].filter((part):part is string=>!!part),
      send:(signal:AbortSignal)=>this.send(destination,{payload,headers,signal},schema,value=>providerMeter(config.provider,value,embedding)),
    };
  }

  private async send<S extends z.ZodTypeAny>(destination:string,
    {payload,headers,signal}:{payload:string;headers:Record<string,string>;signal:AbortSignal},schema:S,
    meter:(value:unknown)=>AiMeter):Promise<{data:z.output<S>;meter:AiMeter}> {
    let response;
    try {
      response=await this.outbound.request(destination,{method:'POST',body:payload,headers,signal});
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===504) throw new AiProviderFailure(true,false,0,{timeout:true});
      throw new AiProviderFailure(!(error instanceof ApiError) || error.getStatus()>=500);
    }
    if (response.status<200 || response.status>=300)
      throw new AiProviderFailure(response.status===408 || response.status===429 || response.status>=500,
        false,retryDelay(response.headers['retry-after']),[408,504].includes(response.status)?{timeout:true}:undefined);
    let value:unknown;
    try {
      value=JSON.parse(response.body.toString('utf8'));
    } catch {
      throw invalidAnswer(zeroMeter);
    }
    const receipt=meter(value);
    const parsed=schema.safeParse(value);
    if (!parsed.success) throw invalidAnswer(receipt);
    return {data:parsed.data,meter:receipt};
  }

  // The parts are everything that leaves the instance; nothing is sent before send().
  chat(config:AiProviderSettings,system:string,input:unknown):AiChatRequest {
    const user={role:'user',content:JSON.stringify(input)};
    const messages=[{role:'system',content:system},user];
    if (config.provider==='anthropic') {
      const {parts,send}=this.request(config,'/messages',{model:config.model,max_tokens:2500,system,messages:[user]},anthropic);
      return {parts,send:async signal=>{
        const {data,meter}=await send(signal);
        return {text:data,...meter};
      }};
    }
    if (config.provider==='ollama') {
      const {parts,send}=this.request(config,'/api/chat',{model:config.model,messages,stream:false,options:{num_predict:2500}},ollama);
      return {parts,send:async signal=>{
        const {data,meter}=await send(signal);
        return {text:data.message.content,...meter};
      }};
    }
    const limit=new URL(config.endpoint).hostname==='api.openai.com' ? {max_completion_tokens:2500} : {max_tokens:2500};
    const {parts,send}=this.request(config,'/chat/completions',{model:config.model,messages,stream:false,...limit},openai);
    return {parts,send:async signal=>{
      const {data,meter}=await send(signal);
      return {text:data.choices[0]!.message.content,...meter};
    }};
  }

  async embed(config:AiProviderSettings,input:string[],signal:AbortSignal):Promise<AiMeter & {vectors:number[][]}> {
    if (!config.embeddingModel || config.provider==='anthropic') throw new AiProviderFailure(false);
    const body={model:config.embeddingModel,input};
    let vectors:number[][];
    let meter:AiMeter;
    if (config.provider==='ollama') {
      const result=await this.request(config,'/api/embed',{...body,truncate:true},ollamaEmbeddings,true).send(signal);
      ({data:{embeddings:vectors},meter}=result);
    } else {
      const result=await this.request(config,'/embeddings',body,openaiEmbeddings,true).send(signal);
      meter=result.meter;
      const ordered=result.data.data.sort((a,b)=>a.index-b.index);
      if (ordered.some(({index},i)=>index!==i)) throw invalidAnswer(meter);
      vectors=ordered.map(item=>item.embedding);
    }
    if (vectors.length!==input.length || vectors.some(item=>item.length!==vectors[0]?.length))
      throw invalidAnswer(meter);
    return {vectors,...meter};
  }
}
