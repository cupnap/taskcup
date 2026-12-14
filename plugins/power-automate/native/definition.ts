import {actionNames,actionSpecs,fields,scopes,taskcupOrigin,triggerNames,triggerSpecs,type FieldName} from '../../connector-tools/contract.ts';

type Definition=Record<string,unknown>;
const text={type:'string'};
const uuid={...text,format:'uuid'};
const issue={type:'object',properties:{id:uuid,key:text,projectId:uuid,title:text,description:text,descriptionVersion:{type:'integer'}}};
const comment={type:'object',properties:{id:uuid,body:text}};
const webhook={type:'object',properties:{version:{type:'integer'},id:uuid,event:text,time:{...text,format:'date-time'},
  objects:{type:'array',items:{type:'object',properties:{kind:text,id:uuid,projectId:uuid,key:text,operation:text,
    fields:{type:'object',properties:{title:text,description:text,statusId:uuid}},comment,
    changes:{type:'array',items:{type:'object',properties:{field:text}}},
  }}},
}};

function pathParameter(name:'projectId'|'hookId'|'issueKey') {
  return {name,in:'path',required:true,...(name==='issueKey'?text:uuid),description:name==='hookId'?'Webhook ID':fields[name].label};
}
function paramSchema(name:FieldName) {return {type:fields[name].type,title:fields[name].label};}

export function powerDefinitions(origin:string,brokerOrigin:string,clientId:string) {
  const server=new URL(taskcupOrigin(origin));
  const broker=taskcupOrigin(brokerOrigin);
  const authorizationUrl=broker+'/authorize',tokenUrl=broker+'/token';
  const paths:Record<string,Definition>={};
  const policies:Definition[]=[];
  function route(operation:string,newPath:string) {
    policies.push({templateId:'routerequesttoendpoint',title:'Route '+operation,parameters:{
      'x-ms-apimTemplate-operationName':[operation],'x-ms-apimTemplateParameter.newPath':newPath,
    }});
  }
  for (const name of actionNames) {
    const spec=actionSpecs[name];
    const actual=spec.path;
    const path=name==='transitionIssue'?'/api/connector/transition/{issueKey}':actual;
    if (path!==actual) route(name,actual);
    const parameters:Array<Definition>=[];
    const query:FieldName[]=[];
    const required:FieldName[]=[];
    for (const key of [...spec.required,...spec.optional]) {
      if (actual.includes('{'+key+'}') && (key==='projectId' || key==='issueKey')) parameters.push(pathParameter(key));
      else query.push(key);
      if ((spec.required as readonly FieldName[]).includes(key) && key!=='projectId' && key!=='issueKey') required.push(key);
    }
    if (spec.method==='GET') parameters.push(...query.map(key=>({name:key,in:'query',required:required.includes(key),
      type:fields[key].type,description:fields[key].label})));
    else parameters.push({in:'body',name:'body',required:true,schema:{type:'object',...(required.length && {required}),
      properties:Object.fromEntries(query.map(key=>[key,paramSchema(key)])),
    }});
    const response=name==='searchIssues'?{type:'object',properties:{items:{type:'array',items:issue},nextCursor:text}}
      :name==='addComment'?comment:issue;
    paths[path]={...paths[path],[spec.method.toLowerCase()]:{operationId:name,summary:spec.label,description:spec.description,parameters,
      responses:{[spec.method==='POST'?'201':'200']:{description:'Completed',schema:response}},
    }};
  }
  const hook='/api/oauth/projects/{projectId}/webhooks';
  for (const name of triggerNames) {
    const spec=triggerSpecs[name];
    route(name,hook);
    const properties={url:{...text,'x-ms-notification-url':true,'x-ms-visibility':'internal'},
      events:{type:'array',items:{...text,enum:[spec.event]},default:[spec.event],'x-ms-visibility':'internal'},
      autoRenew:{type:'boolean',enum:[true],default:true,'x-ms-visibility':'internal'},
      ...('filter' in spec && {trigger:{...text,enum:[spec.filter],default:spec.filter,'x-ms-visibility':'internal'}}),
    };
    paths['/api/connector/projects/{projectId}/'+name]={
      'x-ms-notification-content':{description:'Taskcup event batch',schema:{$ref:'#/definitions/TaskcupEvent'}},
      post:{operationId:name,summary:spec.label,description:'Subscribe the flow to a Taskcup project event.',
        'x-ms-trigger':'single',parameters:[pathParameter('projectId'),{in:'body',name:'subscription',required:true,
          schema:{type:'object',required:Object.keys(properties),properties}}],
        responses:{201:{description:'Subscribed',headers:{Location:text},schema:{type:'object',properties:{id:uuid,expiresAt:{...text,format:'date-time'}}}}},
      },
    };
  }
  paths[hook+'/{hookId}']={delete:{operationId:'removeSubscription',summary:'Remove subscription','x-ms-visibility':'internal',
    parameters:[pathParameter('projectId'),pathParameter('hookId')],responses:{204:{description:'Removed'}}}};
  paths[hook+'/{hookId}/refresh']={post:{operationId:'renewSubscription',summary:'Renew Taskcup subscription',
    description:'Extend the subscription before its expiration timestamp.',parameters:[pathParameter('projectId'),pathParameter('hookId')],
    responses:{200:{description:'Renewed',schema:{type:'object',properties:{id:uuid,expiresAt:{...text,format:'date-time'}}}}}}};
  return {
    definition:{swagger:'2.0',info:{title:'Taskcup',description:'Manage issues and respond to Taskcup events.',version:'1.0.0'},
      host:server.host,schemes:['https'],basePath:'/',consumes:['application/json'],produces:['application/json'],paths,
      definitions:{TaskcupEvent:webhook},security:[{oauth2:scopes}],
      securityDefinitions:{oauth2:{type:'oauth2',flow:'accessCode',authorizationUrl,tokenUrl,
        scopes:Object.fromEntries(scopes.map(scope=>[scope,scope]))}},
    },
    properties:{properties:{iconBrandColor:'#4054B2',capabilities:['actions','triggers'],policyTemplateInstances:policies,
      connectionParameters:{token:{type:'oauthSetting',oAuthSettings:{identityProvider:'oauth2',clientId,scopes:[scopes.join(' ')],
        customParameters:{authorizationUrl:{value:authorizationUrl},tokenUrl:{value:tokenUrl},refreshUrl:{value:tokenUrl}},
      }}},
    }},
  };
}
