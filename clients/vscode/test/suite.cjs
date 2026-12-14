const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {join} = require('node:path');
const vscode = require('vscode');

exports.run = async function () {
  const extension = vscode.extensions.getExtension('taskcup.taskcup');
  assert.ok(extension, 'Taskcup is installed from its VSIX');
  await extension.activate();
  const commands = await vscode.commands.getCommands();
  for (const action of ['connect','myIssues','tql','create','transition','branch']) {
    assert.ok(commands.includes('taskcup.'+action), 'Taskcup command '+action+' is registered by the VSIX');
  }
  console.log('PASS VSIX activates and registers token login, My Issues, TQL, creation, transition and branch');

  const workspace = vscode.workspace.workspaceFolders[0].uri;
  const git = (await vscode.extensions.getExtension('vscode.git').activate()).getAPI(1);
  const nativeRepo = await git.openRepository(workspace);
  assert.ok(nativeRepo ?? git.repositories[0], 'The Git extension opened the test repository');
  const disposables = [];
  const token = 'trk_' + '0'.repeat(43);
  const registry = new Map();
  const origin = 'https://taskcup.example.test';
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url,init) => {
    assert.equal(url,origin+'/api/issues/SHIP-38');
    assert.equal(init.headers.authorization,'Bearer '+token);
    return Response.json({key:'SHIP-38',title:'Релиз $(touch bad) ../ index',
      id:'00000000-0000-4000-8000-000000000001',projectId:'00000000-0000-4000-8000-000000000002'});
  };
  try {
    const {activate} = require(join(extension.extensionPath,'extension.cjs'));
    activate({subscriptions:disposables,
      globalState:{get:()=>origin,update:async()=>{}},
      secrets:{get:async()=>token,store:async()=>{},delete:async()=>{}},
    },{
      commands:{registerCommand(key,fn){registry.set(key,fn);return vscode.commands.registerCommand(key+'.native',fn);}},
      env:vscode.env,Uri:vscode.Uri,workspace:vscode.workspace,extensions:vscode.extensions,
      window:{
        showInputBox:async()=>'SHIP-38',
        showQuickPick:async items=>items[0],
        showInformationMessage:async()=>{},
        showErrorMessage:message=>assert.fail(message),
      },
    });
    assert.ok(registry.has('taskcup.branch'));
    await vscode.commands.executeCommand('taskcup.branch.native');
    const actual=execFileSync('git',['branch','--show-current'],{cwd:workspace.fsPath,encoding:'utf8'}).trim();
    assert.equal(actual,'SHIP-38-touch-bad-index');
    console.log('PASS native Git in a trusted VS Code workspace checks out a sanitized branch');
  } finally {
    globalThis.fetch=fetch;
    for (const disposable of disposables) disposable.dispose();
  }

  const projectId='00000000-0000-4000-8000-000000000002';
  const person='00000000-0000-4000-8000-000000000003';
  const oldStatus='00000000-0000-4000-8000-000000000005';
  const done='00000000-0000-4000-8000-000000000006';
  const reason='00000000-0000-4000-8000-000000000004';
  const updatedAt='2026-03-19T13:01:02.321001Z';
  const issue={id:'00000000-0000-4000-8000-000000000001',key:'SHIP-38',projectId,typeId:reason,
    title:'Задержка доставки',statusId:oldStatus,assigneeId:null,updatedAt};
  const target='/api/issues/SHIP-38';
  const inputValues=[];
  const requests=[];
  const dialogs=[];
  const opened=[];
  const commandContext={subscriptions:disposables,
    globalState:{get:()=>origin,update:async()=>{}},
    secrets:{get:async()=>token,store:async()=>{},delete:async()=>{}},
  };
  let captures=[];
  globalThis.fetch=async (url,init)=>{
    assert.equal(init.headers.authorization,'Bearer '+token);
    const request=new URL(url);
    assert.equal(request.origin,origin);
    const body=init.body && JSON.parse(init.body);
    requests.push({method:init.method,route:request.pathname,body});
    if (init.method==='PATCH' || init.method==='POST') return Response.json(issue);
    if (request.pathname===target) return Response.json(issue);
    if (request.pathname===target+'/transitions') return Response.json([{id:done,name:'Закрыть',
      screen:{fields:[reason,'dueDate'],required:[reason,'dueDate']}}]);
    if (request.pathname===target+'/ide/transition-fields') {
      assert.equal(request.searchParams.get('statusId'),done);
      return Response.json({expectedStatusId:oldStatus,expectedUpdatedAt:updatedAt,fields:[
        {id:reason,name:'Основание решения',kind:'text',options:[]},{id:'dueDate',name:null,kind:'date',options:[]},
      ]});
    }
    if (request.pathname===target+'/ide/assignees') return Response.json({items:[{id:person,name:'Оператор Красок'}],nextCursor:null,allowUnassigned:true});
    if (request.pathname===target+'/comments') return Response.json({items:[{
      id:reason,body:'Обновление склада',author:{name:'Оператор Красок'},createdAt:updatedAt,
    }],nextCursor:null});
    if (request.pathname===target+'/ide/comment-renderer') return Response.json({renderer:'plain'});
    assert.fail('Unexpected Taskcup fixture request '+url);
  };
  try {
    const {activate} = require(join(extension.extensionPath,'extension.cjs'));
    activate(commandContext,{
      commands:{registerCommand(key,fn){return vscode.commands.registerCommand(key+'.form',fn);}},
      env:{language:'ru',openExternal:async uri=>{opened.push(String(uri));return true;}},
      Uri:vscode.Uri,workspace:vscode.workspace,extensions:vscode.extensions,
      window:{
        showInputBox:async options=>{dialogs.push(options.prompt);return inputValues.shift();},
        showQuickPick:async (items,options)=>{
          dialogs.push(options.title);
          const label=captures.shift();
          return label?items.find(item=>item.label===label):items[0];
        },
        showInformationMessage:async()=>{},
        showErrorMessage:message=>assert.fail(message),
      },
    });
    inputValues.push('SHIP-38','Подтверждена приёмка партии','2026-12-01');
    await vscode.commands.executeCommand('taskcup.transition.form');
    assert.deepEqual(opened,[],'Required transition fields must stay in the IDE');
    assert.ok(dialogs.includes('Основание решения'));
    assert.deepEqual(requests.at(-1),{method:'PATCH',route:target+'/ide/transition',body:{
      statusId:done,expectedStatusId:oldStatus,expectedUpdatedAt:updatedAt,
      fields:{dueDate:'2026-12-01',extensions:{customFields:{[reason]:'Подтверждена приёмка партии'}}},
    }});
    const writes=requests.filter(request=>request.method==='PATCH').length;
    inputValues.push('SHIP-38','Отменённый черновик');
    await vscode.commands.executeCommand('taskcup.transition.form');
    assert.equal(requests.filter(request=>request.method==='PATCH').length,writes,'Cancel does not submit a partial transition');
    assert.ok(commands.includes('taskcup.assign') && commands.includes('taskcup.comments'));
    inputValues.push('SHIP-38','Оператор');
    captures=['Оператор Красок'];
    await vscode.commands.executeCommand('taskcup.assign.form');
    assert.deepEqual(requests.at(-1),{method:'PATCH',route:target+'/ide/assignee',body:{
      expectedAssigneeId:null,assigneeId:person,
    }});
    inputValues.push('SHIP-38','Сверка завершена');
    captures=['Добавить комментарий'];
    await vscode.commands.executeCommand('taskcup.comments.form');
    assert.deepEqual(requests.at(-1),{method:'POST',route:target+'/comments',body:{body:'Сверка завершена'}});
    console.log('PASS native Taskcup commands submit required custom fields, assignment and comments without opening a browser');
  } finally {
    globalThis.fetch=fetch;
    for (const disposable of disposables) disposable.dispose();
  }
};
