import {
  actionNames,actionRequest,actionSpecs,fields,hookInput,hookPath,hookRecords,hooksPath,scopes,taskcupOrigin,triggerNames,triggerSpecs,
  type ActionName,type ActionRequest,type TriggerName,
} from '../../connector-tools/contract.ts';

const sampleProject='5d266951-81db-48d5-94d5-c01231b308dc';
const sampleObject='6fafd7c1-6be8-4a9e-9499-dddb1385e821';

type Data=Record<string,unknown>;
type Zapier={request(options:{url:string;method:string;headers?:Record<string,string>;body?:string;params?:Data;redirect?:'error'}):
  Promise<{status:number;json:unknown;throwForStatus():void}>};
type Bundle={inputData:Data;authData:{access_token:string;refresh_token?:string};targetUrl?:string;subscribeData?:Data;rawRequest?:{content?:string}};

function url(path:string) {return taskcupOrigin(process.env.TASKCUP_ORIGIN)+path;}
async function request(z:Zapier,bundle:Bundle,input:ActionRequest|{method:'DELETE';path:string}) {
  const response=await z.request({url:url(input.path),method:input.method,redirect:'error',
    params:'query' in input?input.query:undefined,
    headers:{Authorization:'Bearer '+bundle.authData.access_token,'Content-Type':'application/json'},
    body:'body' in input && input.body?JSON.stringify(input.body):undefined,
  });
  response.throwForStatus();
  return response.status===204?{}:response.json;
}

const exchange=(refresh:boolean)=>({
  url:'{{process.env.TASKCUP_ORIGIN}}/api/oauth/token',method:'POST',
  headers:{'Content-Type':'application/x-www-form-urlencoded'},
  body:{client_id:'{{process.env.CLIENT_ID}}',client_secret:'{{process.env.CLIENT_SECRET}}',
    ...(refresh?{grant_type:'refresh_token',refresh_token:'{{bundle.authData.refresh_token}}'}:{
      grant_type:'authorization_code',code:'{{bundle.inputData.code}}',redirect_uri:'{{bundle.inputData.redirect_uri}}',
      code_verifier:'{{bundle.inputData.code_verifier}}',
    }),
  },
});

function trigger(name:TriggerName) {
  const spec=triggerSpecs[name];
  const sample=name==='versionCreated'?{kind:'release',id:sampleObject,projectId:sampleProject,operation:'create'}:{
    kind:'issue',id:sampleObject,projectId:sampleProject,key:'SHIP-25',fields:{title:'Warehouse dispatch',description:'Verify the shipping labels.'},
    ...(name==='issueUpdated' && {changes:[{field:'title',before:'Dispatch',after:'Warehouse dispatch'}]}),
    ...(name==='issueTransitioned' && {changes:[{field:'statusId',before:sampleProject,after:sampleObject}]}),
    ...(name==='commentAdded' && {comment:{id:sampleProject,body:'Incoming labels checked.'}}),
  };
  return {key:name,noun:name==='versionCreated'?'Version':'Issue',display:{label:spec.label,description:`Runs when Taskcup reports: ${spec.label.toLowerCase()}.`},
    operation:{type:'hook',inputFields:[{key:'projectId',label:fields.projectId.label,type:'string',required:true}],
      performSubscribe:async(z:Zapier,bundle:Bundle)=>{
        if (!bundle.targetUrl) throw Error('Zapier did not provide a webhook URL');
        const result=await request(z,bundle,{method:'POST',path:hooksPath(bundle.inputData.projectId),body:hookInput(name,bundle.targetUrl)}) as Data;
        return {id:result.id,expiresAt:result.expiresAt};
      },
      performUnsubscribe:(z:Zapier,bundle:Bundle)=>request(z,bundle,{method:'DELETE',path:hookPath(bundle.inputData.projectId,bundle.subscribeData?.id)}),
      perform:(_z:Zapier,bundle:Bundle)=>{
        // Zapier manages the unique callback URL. It only exposes subscribe data during unsubscribe.
        try {return hookRecords(name,JSON.parse(bundle.rawRequest?.content??''));} catch {return [];}
      },
      sample:{id:'sample:1',event:spec.event,time:'2026-06-01T14:00:00.000Z',object:sample},
    },
  };
}

function action(name:ActionName) {
  const spec=actionSpecs[name];
  return {key:name,noun:'Issue',display:{label:spec.label,description:spec.description},operation:{
    inputFields:[...spec.required,...spec.optional].map(key=>({key,label:fields[key].label,type:fields[key].type,required:(spec.required as readonly string[]).includes(key)})),
    perform:async(z:Zapier,bundle:Bundle)=>{
      const result=await request(z,bundle,actionRequest(name,bundle.inputData));
      if (name==='searchIssues') {
        const page=result as {items:Data[];nextCursor:string|null};
        return page.items.map(item=>({...item,nextCursor:page.nextCursor}));
      }
      return name==='getIssue'?[result]:result;
    },
  }};
}

export function createZapierApp(platformVersion:string) {
  const writes=actionNames.filter(name=>actionSpecs[name].method!=='GET');
  const reads=actionNames.filter(name=>actionSpecs[name].method==='GET');
  return {version:'1.0.0',platformVersion,authentication:{type:'oauth2',connectionLabel:'Taskcup',
    test:(z:Zapier,bundle:Bundle)=>request(z,bundle,{method:'GET',path:'/api/projects',query:{limit:1}}),
    oauth2Config:{scope:scopes.join(' '),autoRefresh:true,enablePkce:true,
      authorizeUrl:{url:'{{process.env.TASKCUP_ORIGIN}}/api/oauth/authorize',params:{client_id:'{{process.env.CLIENT_ID}}',response_type:'code',
        code_challenge:'{{bundle.inputData.code_challenge}}',code_challenge_method:'S256'}},
      getAccessToken:exchange(false),refreshAccessToken:exchange(true),
    }},
    triggers:Object.fromEntries(triggerNames.map(name=>[name,trigger(name)])),
    creates:Object.fromEntries(writes.map(name=>[name,action(name)])),
    searches:Object.fromEntries(reads.map(name=>[name,action(name)])),
  };
}
