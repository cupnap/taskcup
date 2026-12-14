import assert from 'node:assert/strict';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import {type IssueTestUser,issueFixture,response} from './issues-fixture';

export async function issueToolClient(f:Awaited<ReturnType<typeof issueFixture>>, user:IssueTestUser, scopes=['write'],validateSchemas=true) {
  const {secret}=await response<{secret:string}>(await f.request(user,'/profile/tokens','POST',{name:'Помощник диспетчера',scopes}),201);
  const url=new URL('/mcp?tools=all',f.base);
  const headers:Record<string,string>={authorization:'Bearer '+secret,'content-type':'application/json',accept:'application/json, text/event-stream'};
  let id=0;
  const post=(method:string,params:unknown,notification=false)=>fetch(url,{method:'POST',headers,
    body:JSON.stringify({jsonrpc:'2.0',...(!notification&&{id:++id}),method,params})});
  const init=await post('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'taskcup-fixture',version:'1'},capabilities:{}});
  assert.equal(init.status,200,await init.text());
  headers['Mcp-Session-Id']=init.headers.get('mcp-session-id')!;
  headers['MCP-Protocol-Version']='2025-11-25';
  assert.equal((await post('notifications/initialized',{},true)).status,202);
  type OutputSchema=Parameters<AjvJsonSchemaValidator['getValidator']>[0];
  const schemas=new Map<string,OutputSchema>();
  const validator=new AjvJsonSchemaValidator();
  async function validate(name:string,data:unknown){
    if(!schemas.has(name)){
      let cursor:string|undefined;
      do{
        const listed=await response<{result:{tools:{name:string;outputSchema:OutputSchema}[];nextCursor?:string}}>(
          await post('tools/list',cursor?{cursor}:{}),200);
        for(const tool of listed.result.tools) schemas.set(tool.name,tool.outputSchema);
        cursor=listed.result.nextCursor;
      }while(cursor && !schemas.has(name));
    }
    const output=schemas.get(name);
    assert.ok(output,'Tool missing from tools/list: '+name);
    const check=validator.getValidator(output);
    if(name==='getIssue' || name==='createIssue')
      assert.equal(check({data:{title:123},truncated:false}).valid,false,'The advertised issue schema must specify its fields');
    const result=check(data);
    assert.equal(result.valid,true,name+' '+result.errorMessage);
  }
  return async function call<T>(name:string,args:Record<string,unknown>,success:boolean|'unavailable'|'insufficient_scope'=true) {
    const res=await post('tools/call',{name,arguments:args});
    const body=await res.text();
    const msg=JSON.parse(res.headers.get('content-type')?.startsWith('text/event-stream')?
      body.split('\n').find(line=>line.startsWith('data:'))!.slice(5):body);
    if(success==='insufficient_scope'){
      assert.equal(res.status,403,body);
      assert.match(res.headers.get('www-authenticate')??'',/error="insufficient_scope", scope="write"/);
      return msg.error as T;
    }
    if(success==='unavailable'){
      assert.equal(msg.error?.code,-32602,body);
      return msg.error as T;
    }
    assert.equal(res.status,200,body);
    const result=msg.result;
    assert.ok(result,body);
    assert.equal(result.isError===true,!success,body);
    if(success && validateSchemas) await validate(name,result.structuredContent);
    if(!success) assert.ok(result.structuredContent.error.status>=400 && result.structuredContent.error.status<500,body);
    return (success?result.structuredContent.data:result.structuredContent.error) as T;
  };
}
