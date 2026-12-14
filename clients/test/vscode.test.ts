import assert from 'node:assert/strict';
import test from 'node:test';
import {activate} from '../vscode/extension.ts';

test('VS Code uses personal secrets and opens a pull request selected in the IDE',async t=>{
  const origin='https://taskcup.example.test';
  const url='https://git.example.test/projects/infra/merge_requests/7';
  const secret='trk_'+'k'.repeat(43);
  const callbacks=new Map<string,()=>Promise<void>>();
  const state=new Map<string,unknown>();
  const secrets=new Map<string,string>();
  const alerts:string[]=[];
  const opened:unknown[]=[];
  const queries=[origin,secret,'SHIP-12','SHIP-12'];
  t.mock.method(globalThis,'fetch',async (path:string,options:RequestInit)=>{
    assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+secret);
    if (path===origin+'/api/projects?limit=20') return Response.json({items:[],nextCursor:null});
    else if (path===origin+'/api/issues/SHIP-12/development/request?limit=20') return Response.json({
      items:[{id:'00000000-0000-4000-8000-000000000001',kind:'request',title:'Выгрузка остатков',
        number:'7',status:'open',url,repository:{name:'Платформа доставки'}}],
      nextCursor:null,
    });
    return Response.json({error:{code:'NOT_FOUND',message:'Resource not found'}},{status:404});
  });
  const disposable={dispose:()=>undefined};
  activate({
    subscriptions:[],
    globalState:{get<T>(key:string){return state.get(key) as T|undefined;},async update(key,value){state.set(key,value);}},
    secrets:{async get(key){return secrets.get(key);},async store(key,value){secrets.set(key,value);},async delete(key){secrets.delete(key);}},
  },{
    commands:{registerCommand(command,callback){callbacks.set(command,callback);return disposable;}},
    env:{language:'ru',async openExternal(uri){opened.push(uri);return true;}},
    window:{
      async showInputBox(options){const value=queries.shift(); if (value===secret) assert.equal(options.password,true);return value;},
      async showQuickPick(items){assert.equal(items[0]?.label,'Выгрузка остатков');return items[0];},
      async showInformationMessage(){},
      async showErrorMessage(text){alerts.push(text);},
    },
    Uri:{parse:value=>value},
  });
  await callbacks.get('taskcup.connect')!();
  assert.deepEqual([...state.values()],[origin]);
  assert.deepEqual([...secrets.values()],[secret]);
  await callbacks.get('taskcup.pullRequests')!();
  assert.deepEqual(opened,[url]);
  await callbacks.get('taskcup.issue')!();
  assert.equal(alerts[0],'Ресурс Taskcup недоступен.');
  await callbacks.get('taskcup.disconnect')!();
  assert.equal(secrets.size,0);
});

test('VS Code opens My Issues, queries TQL, creates and transitions a task, and branches only in a trusted workspace',async t=>{
  const origin='https://taskcup.example.test';
  const secret='trk_'+'r'.repeat(43);
  const projectId='00000000-0000-4000-8000-000000000002';
  const typeId='00000000-0000-4000-8000-000000000009';
  const oldStatus='00000000-0000-4000-8000-000000000005';
  const nextStatus='00000000-0000-4000-8000-000000000006';
  const issue={id:'00000000-0000-4000-8000-000000000001',key:'SHIP-12',projectId,title:'Исправить выдачу ../ $(touch unsafe)',statusId:oldStatus};
  const requests:{path:string;method:string;body?:unknown}[]=[];
  const branches:string[]=[];
  const errors:string[]=[];
  const commands=new Map<string,()=>Promise<void>>();
  const inputs:string[]=[];
  const picks:number[]=[];
  const workspace={isTrusted:false};
  t.mock.method(globalThis,'fetch',async (input:string,options:RequestInit)=>{
    const url=new URL(input);
    assert.equal(url.origin,origin);
    assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+secret);
    assert.equal(options.redirect,'error');
    requests.push({path:url.pathname+url.search,method:options.method??'GET',
      ...(typeof options.body==='string'&&{body:JSON.parse(options.body)})});
    if (url.pathname==='/api/query/search') return Response.json({items:[issue],nextCursor:null});
    if (url.pathname==='/api/projects') return Response.json({items:[{id:projectId,key:'SHIP',name:'Доставка'}],nextCursor:null});
    if (url.pathname==='/api/projects/'+projectId+'/issue-options') return Response.json({types:[{id:typeId,name:'Ошибка',subtask:false}]});
    if (url.pathname==='/api/projects/'+projectId+'/issues') return Response.json({key:'SHIP-13'},{status:201});
    if (url.pathname==='/api/issues/SHIP-12/transitions') return Response.json([{id:nextStatus,name:'Готово'}]);
    if (url.pathname==='/api/issues/SHIP-12') return Response.json(issue);
    return new Response(null,{status:404});
  });
  const editor={
    commands:{registerCommand(command:string,callback:()=>Promise<void>){commands.set(command,callback);return {dispose(){}};}},
    env:{language:'ru',async openExternal(){return true;}},
    window:{
      async showInputBox(){return inputs.shift();},
      async showQuickPick<T>(items:readonly T[]){const index=picks.shift();return index===undefined?undefined:items[index];},
      async showInformationMessage(){},
      async showErrorMessage(text:string){errors.push(text);},
    },
    Uri:{parse:(value:string)=>value},
    workspace,
    extensions:{getExtension:()=>({async activate(){return {getAPI:()=>({repositories:[{
      rootUri:{path:'/work/доставка'},
      async createBranch(name:string,checkout:boolean){assert.equal(checkout,true);branches.push(name);},
    }]})};}})},
  };
  activate({
    subscriptions:[],
    globalState:{get<T>(){return origin as T;},async update(){}},
    secrets:{async get(){return secret;},async store(){},async delete(){}},
  },editor);
  async function run(command:string) {
    const invoke=commands.get('taskcup.'+command);
    assert.ok(invoke,'VS Code command taskcup.'+command+' is registered');
    await invoke();
  }
  await run('myIssues');
  assert.equal(new URL(requests.at(-1)!.path,origin).searchParams.get('q'),'assignee = currentUser() ORDER BY updated DESC');
  inputs.push('project = SHIP AND status != Done');
  await run('tql');
  assert.equal(new URL(requests.at(-1)!.path,origin).searchParams.get('q'),'project = SHIP AND status != Done');
  picks.push(0,0);
  inputs.push('Ошибка при выгрузке');
  await run('create');
  assert.deepEqual(requests.at(-1),{path:'/api/projects/'+projectId+'/issues',method:'POST',
    body:{typeId,title:'Ошибка при выгрузке'}});
  inputs.push('SHIP-12');
  picks.push(0);
  await run('transition');
  assert.deepEqual(requests.at(-1),{path:'/api/issues/SHIP-12',method:'PATCH',
    body:{statusId:nextStatus,expectedStatusId:oldStatus}});
  inputs.push('SHIP-12');
  await run('branch');
  assert.equal(branches.length,0);
  assert.equal(errors.length,1);
  workspace.isTrusted=true;
  inputs.push('SHIP-12');
  await run('branch');
  assert.deepEqual(branches,['SHIP-12-touch-unsafe']);
});

test('VS Code uses the editor language for runtime prompts', async () => {
  const commands = new Map<string, () => Promise<void>>();
  const prompts: string[] = [];
  activate({
    subscriptions: [],
    globalState: {get<T>() {return 'https://taskcup.example.test' as T;}, async update() {}},
    secrets: {async get() {return 'trk_'+'k'.repeat(43);}, async store() {}, async delete() {}},
  }, {
    commands: {registerCommand(name, callback) {commands.set(name, callback); return {dispose() {}};}},
    env: {language: 'es-MX', async openExternal() {return true;}},
    window: {
      async showInputBox({prompt}) {prompts.push(prompt); return undefined;},
      async showQuickPick() {return undefined;},
      async showInformationMessage() {},
      async showErrorMessage() {},
    },
    Uri: {parse: value => value},
  });
  await commands.get('taskcup.tql')!();
  assert.deepEqual(prompts, ['Ejecutar TQL']);
});
