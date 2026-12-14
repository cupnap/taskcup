import {hookInput,hookPath,hookRecords,hooksPath,projectPath,triggerNames,triggerSpecs,verifyHook,type HookSignatures,type TriggerName} from '../../connector-tools/contract.ts';
import {credentials,request,type AuthContext} from './Taskcup.node.ts';

type State={id?:string;projectId?:string;secret?:string;expiresAt?:string;autoRenew?:boolean;trigger?:TriggerName;url?:string;
  signatures?:HookSignatures};
type Context=AuthContext&{
  getWorkflowStaticData(scope:'node'):State;
  getNodeParameter(name:string):unknown;
  getNodeWebhookUrl(name:'default'):string|undefined;
};
type WebhookContext=Context&{
  getRequestObject():{rawBody?:Buffer;body?:unknown;headers:Record<string,string|undefined>;readRawBody?():Promise<void>};
  getResponseObject():{status(code:number):{end():void}};
};

async function renew(context:Context,state:State) {
  const hook=await request(context,'POST',hookPath(state.projectId,state.id)+'/refresh',{body:{autoRenew:true}});
  if (typeof hook.expiresAt!=='string') throw Error('Taskcup did not return the webhook expiration');
  state.expiresAt=hook.expiresAt;
  state.autoRenew=hook.autoRenew===true;
}

async function remove(this:Context) {
  const state=this.getWorkflowStaticData('node');
  if (state.id) {
    try {await request(this,'DELETE',hookPath(state.projectId,state.id));}
    catch (error) {
      if (!(error && typeof error==='object' && 'httpCode' in error && Number(error.httpCode)===404)) throw error;
    }
  }
  delete state.id;
  delete state.projectId;
  delete state.secret;
  delete state.expiresAt;
  delete state.autoRenew;
  delete state.trigger;
  delete state.url;
  delete state.signatures;
  return true;
}

export class TaskcupTrigger {
  description={displayName:'Taskcup Trigger',name:'taskcupTrigger',group:['trigger'],version:1,
    description:'Receive Taskcup issue, comment, and version events',defaults:{name:'Taskcup Trigger'},inputs:[],outputs:['main'],credentials,
    webhooks:[{name:'default',httpMethod:'POST',responseMode:'onReceived',path:'taskcup'}],properties:[
      {displayName:'Project ID',name:'projectId',type:'string',default:'',required:true},
      {displayName:'Trigger',name:'event',type:'options',default:'issueCreated',noDataExpression:true,
        options:triggerNames.map(value=>({name:triggerSpecs[value].label,value}))},
    ],
  };

  webhookMethods={default:{
    async checkExists(this:Context) {
      const state=this.getWorkflowStaticData('node');
      if (!state.id || !state.secret || state.projectId!==this.getNodeParameter('projectId') ||
          state.trigger!==this.getNodeParameter('event') || state.url!==this.getNodeWebhookUrl('default')) return false;
      try {
        await renew(this,state);
        return true;
      } catch (error) {
        if (error && typeof error==='object' && 'httpCode' in error && Number(error.httpCode)===404) return false;
        throw error;
      }
    },
    async create(this:Context) {
      const state=this.getWorkflowStaticData('node');
      const projectId=projectPath(this.getNodeParameter('projectId'));
      const trigger=this.getNodeParameter('event') as TriggerName;
      const url=this.getNodeWebhookUrl('default');
      if (!url) throw Error('n8n did not provide a webhook URL');
      if (state.id) await remove.call(this);
      const hook=await request(this,'POST',hooksPath(projectId),{body:hookInput(trigger,url)});
      if (typeof hook.secret!=='string' || typeof hook.id!=='string' || typeof hook.expiresAt!=='string')
        throw Error('Taskcup did not return webhook credentials');
      Object.assign(state,{id:hook.id,secret:hook.secret,expiresAt:hook.expiresAt,autoRenew:hook.autoRenew===true,projectId,trigger,url});
      return true;
    },
    delete:remove,
  }};

  async webhook(this:WebhookContext) {
    const state=this.getWorkflowStaticData('node');
    const req=this.getRequestObject();
    if (!req.rawBody && req.readRawBody) await req.readRawBody();
    if (!state.secret || !state.trigger || !req.rawBody ||
      !verifyHook(req.rawBody,req.headers['x-taskcup-signature']??'',state.secret,state.signatures ??= {})) {
      this.getResponseObject().status(401).end();
      return {noWebhookResponse:true};
    }
    if (!state.autoRenew && state.id && state.expiresAt && Date.parse(state.expiresAt)-Date.now()<7*86400000) {
      await renew(this,state);
    }
    const records=hookRecords(state.trigger,req.body);
    return records.length?{workflowData:[records.map(json=>({json}))]}:{};
  }
}
