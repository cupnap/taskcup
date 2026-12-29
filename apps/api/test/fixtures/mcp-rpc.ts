import {response} from '../issues-fixture';

const version='2026-07-28';
type Listing={tools:{name:string}[];nextCursor?:string};

export function mcpRpc(base:string,bearer:string) {
  const _meta={'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}};
  const post=(method:string,params:Record<string,unknown>,flat=true)=>fetch(new URL(flat?'/mcp?tools=all':'/mcp',base),{method:'POST',headers:{
    authorization:'Bearer '+bearer,accept:'application/json, text/event-stream','content-type':'application/json',
    'mcp-protocol-version':version,'mcp-method':method,...(method==='tools/call' && {'mcp-name':String(params.name)}),
  },body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,_meta}})});
  async function collect(load:(cursor?:string)=>Promise<Listing>) {
    const names:string[]=[];
    let cursor:string|undefined;
    do {
      const page=await load(cursor);
      names.push(...page.tools.map(tool=>tool.name));
      cursor=page.nextCursor;
    } while (cursor);
    return names;
  }
  const call=(name:string,args:unknown)=>post('tools/call',{name,arguments:args});
  return {
    call,
    async result<T>(name:string,args:unknown) {
      const {result}=await response<{result:{structuredContent:{data:T}}}>(await call(name,args),200);
      return result.structuredContent.data;
    },
    names:()=>collect(async cursor=>(await response<{result:Listing}>(await post('tools/list',cursor?{cursor}:{}),200)).result),
    discover:(query:string)=>collect(async cursor=>(await response<{result:{structuredContent:{data:Listing}}}>(
      await post('tools/call',{name:'discover',arguments:{query,...(cursor && {cursor})}},false),200)).result.structuredContent.data),
  };
}
