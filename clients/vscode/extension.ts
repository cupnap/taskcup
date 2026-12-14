import {ideText} from './messages.ts';
import {failure,language,messages} from '../shared/messages.ts';
import {ClientError,createdIssue,issue,parsedIssue,parsedPage,parsedProject,parsedPullRequest,projects,pullRequests,
  safeHttps,searchIssues,taskcupOrigin,validCredential,webTransport,type Issue,type Page,type Transport} from '../shared/taskcup.ts';
import {addComment,assigneePage,assignees,assignIssue,assignment,branchFromIssue,comment,commentRenderer,comments as commentPage,
  createIssue,directoryChoices,fieldDirectory,issueStatus,issueTypes,myQuery,parseCommentRenderer,parseTransitionFields,projectOptions,tqlQuery,transitionChoices,
  transitionFields,transitionIssue,transitions,type Choice,type FieldValue,type TransitionField} from './issue-actions.ts';

type Input={prompt:string;placeHolder?:string;password?:boolean;ignoreFocusOut?:boolean;value?:string;validateInput?:(input:string)=>string|undefined};
type Entry={label:string;description?:string;detail?:string};
type TextDocument={getText():string};
type Repository={rootUri:{path:string};createBranch(name:string,checkout:boolean):Thenable<void>};
type GitExtension={activate():Thenable<{getAPI(version:1):{repositories:readonly Repository[]}}>};
interface Context {
  subscriptions:{push(disposable:{dispose():unknown}):unknown};
  globalState:{get<T>(key:string):T|undefined;update(key:string,value:unknown):Thenable<void>};
  secrets:{get(key:string):Thenable<string|undefined>;store(key:string,value:string):Thenable<void>;delete(key:string):Thenable<void>};
}
type Thenable<T>=PromiseLike<T>;
interface EditorHost {
  commands:{registerCommand(command:string,callback:()=>Promise<void>):{dispose():unknown}};
  env:{language:string;openExternal(uri:unknown):Thenable<boolean>};
  window:{
    showInputBox(options:Input):Thenable<string|undefined>;
    showQuickPick<T extends Entry>(items:readonly T[],options:{title?:string;placeHolder?:string}):Thenable<T|undefined>;
    showInformationMessage(message:string,...actions:string[]):Thenable<unknown>;
    showErrorMessage(message:string):Thenable<unknown>;
    showTextDocument?(document:TextDocument):Thenable<unknown>;
  };
  Uri:{parse(value:string):unknown};
  workspace?:{isTrusted:boolean;openTextDocument?(options:{language:string;content:string}):Thenable<TextDocument>};
  extensions?:{getExtension(id:string):GitExtension|undefined};
}

const originKey='taskcup.connectedOrigin';
const secretKey=(origin:string)=>'taskcup.credential:'+origin;
export function activate(context:Context,host:EditorHost=require('vscode') as EditorHost) {
  const lang=language(host.env.language),text=messages[lang];
  const ide=ideText[lang];
  const input=(prompt:string)=>host.window.showInputBox({prompt,ignoreFocusOut:true});
  async function connect() {
    const address=await host.window.showInputBox({prompt:text.server,value:context.globalState.get<string>(originKey),ignoreFocusOut:true,
      validateInput(value) {try {taskcupOrigin(value);return undefined;} catch{return text.invalid;}}});
    if (address===undefined) return;
    const origin=taskcupOrigin(address);
    const secret=await host.window.showInputBox({prompt:ide.token,password:true,ignoreFocusOut:true,
      validateInput(value) {return validCredential(value.trim())?undefined:text.invalid;}});
    if (secret===undefined) return;
    await webTransport(origin)(projects(),secret.trim());
    const old=context.globalState.get<string>(originKey);
    await context.secrets.store(secretKey(origin),secret.trim());
    await context.globalState.update(originKey,origin);
    if (old && old!==origin) await context.secrets.delete(secretKey(old));
    await host.window.showInformationMessage(text.linked);
  }

  async function disconnect() {
    const origin=context.globalState.get<string>(originKey);
    if (origin) await context.secrets.delete(secretKey(origin));
    await context.globalState.update(originKey,undefined);
    await host.window.showInformationMessage(text.signedOut);
  }

  async function connection() {
    const origin=context.globalState.get<string>(originKey);
    const token=origin?await context.secrets.get(secretKey(origin)):undefined;
    if (!origin || !token) throw new ClientError(401);
    const transport=webTransport(origin);
    const send:Transport=request=>transport(request,token);
    return {origin,send};
  }

  async function openUrl(url:string) {
    const href=safeHttps(url);
    if (!href) throw new ClientError(400);
    await host.env.openExternal(host.Uri.parse(href));
  }

  async function showPullRequests(send:Transport,key:string) {
    let cursor:string|undefined;
    do {
      const page=parsedPage(await send(pullRequests(key,cursor)),parsedPullRequest);
      if (!page.items.length) {await host.window.showInformationMessage(text.noPulls);return;}
      const options:Array<Entry & {url?:string;more?:true}>=page.items.map(item=>({
        label:item.title,description:item.repository.name+' #'+item.number,
        detail:pullStatus(item.status,ide.pullStatus),url:item.url??undefined,
      }));
      if (page.nextCursor) options.push({label:text.more,more:true});
      const picked=await host.window.showQuickPick(options,{title:key+' · '+text.pullRequests});
      if (picked?.url) await openUrl(picked.url);
      cursor=picked?.more?page.nextCursor??undefined:undefined;
    } while (cursor);
  }

  async function showIssue(origin:string,send:Transport,item:Issue) {
    const options=[
      {label:text.open,action:()=>openUrl(origin+'/browse/'+item.key)},
      {label:text.pullRequests,action:()=>showPullRequests(send,item.key)},
      {label:ide.transition,action:()=>transition(send,item.key)},
      {label:ide.assign,action:()=>assign(send,item.key)},
      {label:ide.comments,action:()=>comments(send,item.key)},
      {label:ide.branch,action:()=>branch(item)},
    ];
    const selected=await host.window.showQuickPick(options,{title:item.key+' · '+item.title});
    if (selected) await selected.action();
  }

  async function choosePage<T>(title:string,load:(cursor?:string)=>Promise<Page<T>>,entry:(item:T)=>Entry) {
    let cursor:string|undefined;
    do {
      const page=await load(cursor);
      if (!page.items.length) return {empty:true} as const;
      const options:Array<Entry & {item?:T;more?:true}>=page.items.map(item=>({...entry(item),item}));
      if (page.nextCursor) options.push({label:text.more,more:true});
      const picked=await host.window.showQuickPick(options,{title});
      if (picked?.item) return {item:picked.item} as const;
      cursor=picked?.more?page.nextCursor??undefined:undefined;
    } while (cursor);
    return {};
  }

  async function search(kind:'text'|'tql'|'mine') {
    const {origin,send}=await connection();
    const title=kind==='mine'?ide.myIssues:kind==='tql'?ide.tql:text.search;
    const query=kind==='mine'?myQuery:await input(title);
    if (!query?.trim()) return;
    const request=kind==='text'?searchIssues:tqlQuery;
    const result=await choosePage(title,async cursor=>parsedPage(await send(request(query,cursor)),parsedIssue),
      item=>({label:item.key,description:item.title}));
    if (result.empty) await host.window.showInformationMessage(text.noIssues);
    if (result.item) await showIssue(origin,send,result.item);
  }

  async function choose<T extends Choice>(items:readonly T[],title:string) {
    return (await host.window.showQuickPick(items.map(item=>({label:item.name,item})),{title}))?.item;
  }

  async function create() {
    const {send}=await connection();
    const project=await choosePage(text.chooseProject,async cursor=>parsedPage(await send(projects(cursor)),parsedProject),
      item=>({label:item.name,description:item.key}));
    if (project.empty) await host.window.showInformationMessage(text.noProjects);
    if (!project.item) return;
    const types=issueTypes(await send(projectOptions(project.item.id)));
    if (!types.length) {await host.window.showInformationMessage(ide.noTypes);return;}
    const type=await choose(types,ide.type);
    if (!type) return;
    const title=await host.window.showInputBox({prompt:text.subject,ignoreFocusOut:true,
      validateInput(value){return !value.trim() || value.trim().length>255?text.invalid:undefined;}});
    if (title===undefined) return;
    const result=createdIssue(await send(createIssue(project.item.id,type.id,title)));
    await host.window.showInformationMessage(result.hidden?text.hidden:text.created+' · '+result.key);
  }

  async function transition(send:Transport,key:string) {
    const current=issueStatus(await send(issue(key)));
    const choices=transitionChoices(await send(transitions(key)));
    if (!choices.length) {await host.window.showInformationMessage(ide.noTransitions);return;}
    const target=await choose(choices,ide.transition);
    if (!target) return;
    let screen:Parameters<typeof transitionIssue>[2];
    if (target.requiresFields) {
      const prepared=parseTransitionFields(await send(transitionFields(current.key,target.id)));
      if (prepared.expectedStatusId!==current.statusId) throw new ClientError(409);
      const fields:Record<string,FieldValue>={};
      for (const field of prepared.fields) {
        const value=await requiredValue(send,current,target.id,field);
        if (value===undefined) return;
        fields[field.id]=value;
      }
      screen={input:prepared,fields};
    }
    await send(transitionIssue(current,target,screen));
    await host.window.showInformationMessage(current.key+' · '+target.name);
  }

  async function chooseAssignee(send:Transport,key:string,title:string,statusId?:string) {
    const name=await input(ide.findPerson);
    if (name===undefined) return;
    let cursor:string|undefined;
    do {
      const page=assigneePage(await send(assignees(key,name.trim(),cursor,statusId)));
      const options:Array<Entry & {id?:string|null;more?:true}>=page.items.map(person=>({label:person.name,id:person.id}));
      if (page.allowUnassigned && !name.trim()) options.push({label:ide.unassigned,id:null});
      if (page.nextCursor) options.push({label:text.more,more:true});
      if (!options.length) {await host.window.showInformationMessage(ide.noOptions);return;}
      const picked=await host.window.showQuickPick(options,{title});
      if (picked?.id!==undefined) return picked.id;
      cursor=picked?.more?page.nextCursor??undefined:undefined;
    } while (cursor);
  }

  async function assign(send:Transport,key:string) {
    const current=assignment(await send(issue(key)));
    const selected=await chooseAssignee(send,current.key,ide.assign);
    if (selected===undefined || selected===current.assigneeId) return;
    await send(assignIssue(current,selected));
    await host.window.showInformationMessage(current.key+' · '+ide.assigned);
  }

  async function editorText(title:string,initial='') {
    if (!host.workspace?.openTextDocument || !host.window.showTextDocument)
      return input(title);
    const draft=await host.workspace.openTextDocument({language:'plaintext',content:initial});
    await host.window.showTextDocument(draft);
    const action=await host.window.showInformationMessage(title+' · '+ide.textInEditor,ide.submit);
    if (action===ide.submit) return draft.getText();
  }

  async function comments(send:Transport,key:string) {
    const current=parsedIssue(await send(issue(key)));
    let cursor:string|undefined;
    do {
      const page=parsedPage(await send(commentPage(current.key,cursor)),comment);
      const options:Array<Entry & {body?:string;more?:true;add?:true}>=[{label:ide.addComment,add:true}];
      options.push(...page.items.map(item=>({label:item.author,description:item.body.replace(/\s+/gu,' ').slice(0,120),body:item.body})));
      if (page.nextCursor) options.push({label:text.more,more:true});
      const selected=await host.window.showQuickPick(options,{title:current.key+' · '+ide.comments});
      if (selected?.add) {
        const value=await editorText(ide.addComment);
        if (value===undefined) return;
        const format=parseCommentRenderer(await send(commentRenderer(current.key)));
        await send(addComment(current.key,value,format));
        await host.window.showInformationMessage(current.key+' · '+text.saved);
      } else if (selected?.body!==undefined) {
        if (host.workspace?.openTextDocument && host.window.showTextDocument) {
          const doc=await host.workspace.openTextDocument({language:'plaintext',content:selected.body});
          await host.window.showTextDocument(doc);
        } else await host.window.showInformationMessage(selected.body);
      }
      cursor=selected?.more?page.nextCursor??undefined:undefined;
    } while (cursor);
  }

  async function requiredValue(send:Transport,current:Issue,statusId:string,field:TransitionField):Promise<FieldValue|undefined> {
    const fieldText=ide.fields as Record<string,string>;
    const title=field.name??fieldText[field.id]??field.id;
    switch (field.kind) {
      case 'assignee': return (await chooseAssignee(send,current.key,title,statusId))??undefined;
      case 'select':
      case 'radio':
        if (!field.options.length) break;
        return (await choose(field.options,title))?.id;
      case 'cascade': {
        const parent=await choose(field.options.filter(item=>!item.parentId),title);
        if (!parent) return;
        const children=field.options.filter(item=>item.parentId===parent.id);
        if (!children.length) return [parent.id];
        const child=await choose([{id:'',name:ide.parentOnly},...children],title);
        return child?child.id?[parent.id,child.id]:[parent.id]:undefined;
      }
      case 'multiselect':
      case 'checkboxes':
        return chooseMany(title,async()=>({items:field.options,nextCursor:null}),true);
      case 'user':
      case 'users':
      case 'version':
      case 'versions':
      case 'group':
      case 'groups':
      case 'project':
        return chooseMany(title,async cursor=>directoryChoices(await send(fieldDirectory(current.projectId,field.kind,cursor))),
          ['users','versions','groups'].includes(field.kind));
      case 'textarea': {
        const value=await editorText(title);
        if (value===undefined) return;
        const valid=parseTextField(field,value);
        if (valid===undefined) throw new ClientError(400);
        return valid;
      }
      case 'readonly':
      case 'hidden-switch':
        break;
      default: {
        const hint=field.kind==='date'?ide.date:field.kind==='datetime'?ide.datetime:field.kind==='labels'?ide.comma:undefined;
        const value=await host.window.showInputBox({prompt:title,placeHolder:hint,ignoreFocusOut:true,
          validateInput(input){return parseTextField(field,input)===undefined?text.invalid:undefined;}});
        return value===undefined?undefined:parseTextField(field,value);
      }
    }
    await host.window.showInformationMessage(ide.noOptions+' · '+title);
  }

  async function chooseMany(title:string,load:(cursor?:string)=>Promise<Page<Choice>>,multiple:boolean) {
    const ids:string[]=[];
    let cursor:string|undefined;
    for (;;) {
      const page=await load(cursor);
      const options:Array<Entry & {id?:string;more?:true;done?:true}>=page.items
        .filter(item=>!ids.includes(item.id)).map(item=>({label:item.name,id:item.id}));
      if (ids.length) options.unshift({label:ide.done,done:true});
      if (page.nextCursor) options.push({label:text.more,more:true});
      if (!options.length) {await host.window.showInformationMessage(ide.noOptions+' · '+title);return;}
      const selected=await host.window.showQuickPick(options,{title});
      if (!selected) return;
      if (selected.done) return ids;
      if (selected.more) {cursor=page.nextCursor??undefined;continue;}
      if (!selected.id) return;
      if (!multiple) return selected.id;
      ids.push(selected.id);
      if (ids.length>=100) return ids;
    }
  }

  async function branch(item:Issue) {
    if (!host.workspace?.isTrusted) {await host.window.showErrorMessage(ide.gitTrust);return;}
    const extension=host.extensions?.getExtension('vscode.git');
    const repositories=extension?(await extension.activate()).getAPI(1).repositories:[];
    if (!repositories.length) {await host.window.showErrorMessage(ide.missingRepository);return;}
    const repo=repositories.length===1?repositories[0]:(await host.window.showQuickPick(
      repositories.map(repository=>({label:repository.rootUri.path,repository})),{title:ide.repository}))?.repository;
    if (!repo) return;
    const name=branchFromIssue(item);
    try {await repo.createBranch(name,true);}
    catch {await host.window.showErrorMessage(ide.gitFailure);return;}
    await host.window.showInformationMessage(ide.branchCreated+' · '+name);
  }

  async function byKey(pulls=false) {
    const {origin,send}=await connection();
    const key=await input(text.target);
    if (key===undefined) return;
    if (pulls) await showPullRequests(send,key);
    else await showIssue(origin,send,parsedIssue(await send(issue(key))));
  }

  async function actionByKey(action:'transition'|'branch'|'assign'|'comments') {
    const {send}=await connection();
    const key=await input(text.target);
    if (key===undefined) return;
    if (action==='branch') return branch(parsedIssue(await send(issue(key))));
    await {transition,assign,comments}[action](send,key);
  }

  for (const [command,handler] of Object.entries({connect,disconnect,search:()=>search('text'),issue:()=>byKey(),
    pullRequests:()=>byKey(true),myIssues:()=>search('mine'),tql:()=>search('tql'),create,
    transition:()=>actionByKey('transition'),branch:()=>actionByKey('branch'),assign:()=>actionByKey('assign'),
    comments:()=>actionByKey('comments')})) {
    context.subscriptions.push(host.commands.registerCommand('taskcup.'+command,async ()=>{
      try {await handler();}
      catch (error) {
        const status=error instanceof ClientError?error.status:503;
        await host.window.showErrorMessage(status===409?ide.stale:failure(lang,status));
      }
    }));
  }
}

function pullStatus(status: string, labels: (typeof ideText)['en']['pullStatus']) {
  return status === 'open' || status === 'merged' || status === 'declined' ? labels[status] : labels.closed;
}

function parseTextField(field:TransitionField,input:string):FieldValue|undefined {
  const value=input.trim();
  if (!value || /[\0\p{Cs}]/u.test(value)) return;
  switch (field.kind) {
    case 'number': {
      if (!/^[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:e[+-]?\d+)?$/i.test(value)) return;
      const number=Number(value.replace(',','.'));
      return Number.isFinite(number)?number:undefined;
    }
    case 'date': return validDate(value)?value:undefined;
    case 'datetime': {
      const millis=Date.parse(value);
      return validDate(value.slice(0,10))&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
        && Number.isFinite(millis)?new Date(millis).toISOString():undefined;
    }
    case 'labels': {
      const labels=[...new Set(value.split(',').map(label=>label.trim()).filter(Boolean))];
      const max=field.id==='labels'?30:100;
      return labels.length&&labels.length<=max&&labels.every(label=>label.length<=(max===30?64:255))?labels:undefined;
    }
    case 'url': {
      try {return value.length<=2048 && /^https?:$/u.test(new URL(value).protocol)?value:undefined;}
      catch {return;}
    }
    case 'textarea': return value.length<=20_000?value:undefined;
    default: return value.length<=255&&!/[\r\n]/u.test(value)?value:undefined;
  }
}

function validDate(value:string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith('0000-')) return false;
  const start=Date.parse(value+'T00:00:00Z');
  return Number.isFinite(start)&&new Date(start).toISOString().slice(0,10)===value;
}
