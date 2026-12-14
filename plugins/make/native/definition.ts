import {actionNames,actionSpecs,fields,scopes,triggerNames,triggerSpecs,type FieldName} from '../../connector-tools/contract.ts';

const origin='{{connection.origin}}';
const connectionOrigin='{{parameters.origin}}';
const authLog={sanitize:['request.headers.authorization','request.body.client_secret','request.body.code',
  'request.body.code_verifier','request.body.refresh_token','response.body.access_token','response.body.refresh_token']};
const credentials={client_id:'{{parameters.clientId}}',client_secret:'{{parameters.clientSecret}}'};
const tokenOutput={data:{origin:connectionOrigin,accessToken:'{{body.access_token}}',refreshToken:'{{body.refresh_token}}',
  expires:'{{addSeconds(now, body.expires_in)}}'}};
const requestHeaders={authorization:'Bearer {{connection.accessToken}}'};
const inputField=(name:FieldName,required:boolean)=>({name,label:fields[name].label,type:fields[name].type==='integer'?'integer':'text',required});
const text=(name:string,label:string)=>({name,label,type:'text'});
const issueInterface=[text('id','ID'),text('key','Issue key'),text('projectId','Project ID'),text('title','Title'),
  text('description','Description'),{name:'descriptionVersion',label:'Description version',type:'integer'}];
const commentInterface=[text('id','Comment ID'),text('body','Body')];
const eventInterface=[text('id','Event ID'),text('event','Event type'),{name:'time',label:'Time',type:'date'},
  {name:'objects',label:'Changed objects',type:'array',spec:[
    text('kind','Object type'),text('id','Object ID'),text('key','Issue key'),text('projectId','Project ID'),text('operation','Operation'),
    {name:'fields',label:'Issue fields',type:'collection',spec:[text('title','Title'),text('description','Description'),text('statusId','Status ID')]},
    {name:'comment',label:'Comment',type:'collection',spec:commentInterface},
    {name:'changes',label:'Changes',type:'array',spec:[text('field','Field'),{name:'before',label:'Previous value',type:'any'},
      {name:'after',label:'New value',type:'any'}]},
  ]},
];

export function makeDefinitions() {
  const connection={type:'oauth2',label:'Taskcup OAuth',defaultScope:scopes,
    parameters:[{name:'origin',label:'Taskcup HTTPS origin',type:'url',required:true},
      {name:'clientId',label:'Client ID',type:'text',required:true},{name:'clientSecret',label:'Client Secret',type:'password',required:true}],
    communication:{
      authorize:{url:connectionOrigin+'/api/oauth/authorize',temp:{codeVerifier:'{{uuid}}{{uuid}}'},
        qs:{client_id:credentials.client_id,redirect_uri:'{{oauth.localRedirectUri}}',response_type:'code',scope:scopes.join(' '),
          code_challenge:"{{base64url(sha256(temp.codeVerifier, 'base64'))}}",code_challenge_method:'S256'},
        response:{temp:{code:'{{query.code}}'}}},
      token:{url:connectionOrigin+'/api/oauth/token',method:'POST',type:'urlencoded',
        body:{...credentials,grant_type:'authorization_code',redirect_uri:'{{oauth.localRedirectUri}}',code:'{{temp.code}}',code_verifier:'{{temp.codeVerifier}}'},
        response:tokenOutput,log:authLog},
      refresh:{url:connectionOrigin+'/api/oauth/token',method:'POST',type:'urlencoded',condition:'{{data.expires < addMinutes(now, 5)}}',
        body:{...credentials,grant_type:'refresh_token',refresh_token:'{{data.refreshToken}}'},response:tokenOutput,log:authLog},
      info:{url:connectionOrigin+'/api/projects',headers:{authorization:'Bearer {{data.accessToken}}'},qs:{limit:1},log:authLog},
    },
  };
  const modules=Object.fromEntries(actionNames.map(name=>{
    const spec=actionSpecs[name];
    const required:readonly FieldName[]=spec.required;
    const names=[...spec.required,...spec.optional];
    const values=Object.fromEntries(names.filter(key=>key!=='issueKey' && key!=='projectId').map(key=>[key,`{{parameters.${key}}}`]));
    const path=spec.path.replace('{projectId}','{{encodeURL(parameters.projectId)}}').replace('{issueKey}','{{encodeURL(parameters.issueKey)}}');
    const outputInterface=name==='addComment'?commentInterface:name==='searchIssues'
      ?[{name:'items',label:'Issues',type:'array',spec:issueInterface},text('nextCursor','Next page cursor')]:issueInterface;
    return [name,{name,label:spec.label,description:spec.description,type:'action',connection:'taskcupOAuth',
      outputInterface,parameters:names.map(key=>inputField(key,required.includes(key))),communication:{url:origin+path,method:spec.method,
        ...(spec.method==='GET'?{qs:values}:{body:values}),response:{output:'{{body}}'},
      }}] as const;
  }));
  const webhooks=Object.fromEntries(triggerNames.map(name=>{
    const spec=triggerSpecs[name];
    const path=origin+'/api/oauth/projects/{{encodeURL(parameters.projectId)}}/webhooks';
    const detachPath=origin+'/api/oauth/projects/{{encodeURL(webhook.projectId)}}/webhooks/{{encodeURL(webhook.id)}}';
    return [name,{name,label:spec.label,type:'dedicated',connection:'taskcupOAuth',parameters:[inputField('projectId',true)],
      attach:{url:path,method:'POST',body:{url:'{{webhook.url}}',events:[spec.event],autoRenew:true,...('filter' in spec && {trigger:spec.filter})},
        response:{data:{id:'{{body.id}}',projectId:'{{parameters.projectId}}',expiresAt:'{{body.expiresAt}}'}},
        log:{sanitize:['request.headers.authorization','request.body.url','response.body.url','response.body.secret']}},
      detach:{url:detachPath,method:'DELETE',log:authLog},
      // The provider routes this event using an unguessable webhook URL. Its IML receives parsed JSON.
      communication:{condition:`{{and(body.version = 1, body.event = '${spec.event}')}}`,output:'{{body}}'},
      module:{name,type:'instant-trigger',label:spec.label,webhook:name,outputInterface:eventInterface},
    }] as const;
  }));
  return {base:{headers:requestHeaders,log:authLog,response:{error:{message:'[{{statusCode}}] {{body.error.code}}'}}},
    connection,modules,webhooks};
}
