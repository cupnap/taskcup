import {actionNames,actionRequest,actionSpecs,fields,taskcupOrigin,type ActionName} from '../../connector-tools/contract.ts';

type Data=Record<string,unknown>;
export type AuthContext={
  getCredentials(name:string):Promise<Data>;
  helpers:{httpRequestWithAuthentication(name:string,options:object):Promise<Data>};
};
export const credentialsName='taskcupOAuth2Api';
export const credentials=[{name:credentialsName,required:true}];

export async function request(context:AuthContext, method:string,path:string, values:{body?:Data;query?:Data}={}) {
  const {origin}=await context.getCredentials(credentialsName);
  return context.helpers.httpRequestWithAuthentication.call(context,credentialsName,{
    method,url:taskcupOrigin(origin)+path,json:true,disableFollowRedirect:true,timeout:15000,body:values.body,qs:values.query,
  });
}

type ExecuteContext=AuthContext&{
  getInputData():unknown[];
  getNodeParameter(name:string,index:number,fallback?:unknown):unknown;
  continueOnFail():boolean;
};

export class Taskcup {
  description={displayName:'Taskcup',name:'taskcup',group:['transform'],version:1,subtitle:'={{$parameter["operation"]}}',
    description:'Manage issues in Taskcup using project permissions',defaults:{name:'Taskcup'},inputs:['main'],outputs:['main'],credentials,
    properties:[{displayName:'Operation',name:'operation',type:'options',default:'createIssue',noDataExpression:true,
      options:actionNames.map(value=>({name:actionSpecs[value].label,value,action:actionSpecs[value].label,description:actionSpecs[value].description}))},
      ...actionNames.flatMap(operation=>{
        const spec=actionSpecs[operation];
        return [...spec.required,...spec.optional].map(name=>({displayName:fields[name].label,name,
          type:fields[name].type==='integer'?'number':'string',required:(spec.required as readonly string[]).includes(name),
          default:fields[name].type==='integer'?0:'',displayOptions:{show:{operation:[operation]}},
        }));
      }),
      {displayName:'Update Description',name:'updateDescription',type:'boolean',default:false,displayOptions:{show:{operation:['updateIssue']}}},
    ],
  };

  async execute(this:ExecuteContext) {
    const output:Array<{json:Data;pairedItem:{item:number}}>=[];
    const items=this.getInputData();
    for (let item=0;item<items.length;item++) {
      try {
        const action=this.getNodeParameter('operation',item) as ActionName;
        const spec=actionSpecs[action];
        const input:Data={};
        const updateDescription=action==='updateIssue' && this.getNodeParameter('updateDescription',item,false)===true;
        for (const name of spec.required) input[name]=this.getNodeParameter(name,item);
        for (const name of spec.optional) {
          const value=this.getNodeParameter(name,item);
          if (name==='description' && action==='updateIssue') {
            if (updateDescription) input[name]=value;
          } else if (value!=='' && value!==0) input[name]=value;
        }
        const call=actionRequest(action,input);
        output.push({json:await request(this,call.method,call.path,call),pairedItem:{item}});
      } catch (error) {
        if (!this.continueOnFail()) throw error;
        output.push({json:{error:'Taskcup request failed'},pairedItem:{item}});
      }
    }
    return [output];
  }
}
