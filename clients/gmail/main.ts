import {acceptToken,authorize,exchange,oauthCode,refresh,revoke,type OAuthConfig,type OAuthToken} from '../shared/oauth.ts';
import {bodyText,ClientError,createdIssue,editorSettings,encoded,isKey,issue,mailWrite,parsedIssue,parsedPage,parsedProject,
  projects,renderer,subjectText,type ClientRequest} from '../shared/taskcup.ts';
import {failure,language,messages,type Language} from '../shared/messages.ts';

const namespace=TASKCUP_GMAIL_ORIGIN+'|'+TASKCUP_GMAIL_CLIENT_ID;
const tokenKey='taskcup.token:' + namespace;
const pendingKey='taskcup.pending:' + namespace;
const props=()=>PropertiesService.getUserProperties();
const locale=(event:GmailAddonEvent)=>language(event.commonEventObject?.userLocale??'en');
const nonce=()=>Utilities.getUuid().replace(/-/g,'')+Utilities.getUuid().replace(/-/g,'');
const config=():OAuthConfig=>({
  origin:TASKCUP_GMAIL_ORIGIN,clientId:TASKCUP_GMAIL_CLIENT_ID,refresh:true,
  redirectUri:'https://script.google.com/macros/d/'+ScriptApp.getScriptId()+'/usercallback',
});
const param=(event:GmailAddonEvent,name:string)=>event.commonEventObject?.parameters?.[name];
const input=(event:GmailAddonEvent,name:string)=>event.commonEventObject?.formInputs?.[name]?.stringInputs?.value[0]??'';
const html=(value:string)=>value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const card=(section:GmailWidget)=>CardService.newCardBuilder()
  .setHeader(CardService.newCardHeader().setTitle('Taskcup')).addSection(section).build();
const note=(text:string)=>CardService.newTextParagraph().setText(html(text));
const handle=(name:string,values:Record<string,string>={})=>CardService.newAction().setFunctionName(name).setParameters(values);
const button=(label:string,action:GmailWidget)=>CardService.newTextButton().setText(label).setOnClickAction(action);
const formField=(name:string,label:string,value:string,multiline=false)=>CardService.newTextInput()
  .setFieldName(name).setTitle(label).setValue(value).setMultiline(multiline);

function invoke(request:ClientRequest,access?:string):unknown {
  const headers:Record<string,string>={Accept:'application/json'};
  if (access) headers.Authorization='Bearer '+access;
  let contentType:string|undefined,payload:string|undefined;
  if (request.form) {
    contentType='application/x-www-form-urlencoded';
    payload=encoded(request.form);
  } else if (request.body!==undefined) {
    contentType='application/json';
    payload=JSON.stringify(request.body);
  }
  try {
    const response=UrlFetchApp.fetch(config().origin+request.path,{
      method:request.method==='GET'?'get':'post',headers,contentType,payload,
      followRedirects:false,muteHttpExceptions:true,validateHttpsCertificates:true,
    });
    const status=response.getResponseCode();
    if (status<200||status>=300) throw new ClientError(status);
    const body=response.getContentText();
    return body?JSON.parse(body) as unknown:undefined;
  } catch (error) {
    if (error instanceof ClientError) throw error;
    throw new ClientError(503);
  }
}

function locked<T>(callback:()=>T):T {
  const lock=LockService.getUserLock();
  if (!lock.tryLock(3000)) throw new ClientError(429);
  try {return callback();}
  finally {lock.releaseLock();}
}

function currentToken():OAuthToken|null {
  const saved=props().getProperty(tokenKey);
  return saved?JSON.parse(saved) as OAuthToken:null;
}

function authorization(lang:Language):never {
  const verifier=nonce();
  const challenge=Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,verifier)).replace(/=+$/,'');
  const state=ScriptApp.newStateToken().withMethod('taskcupCallback').withTimeout(600).createToken();
  props().setProperty(pendingKey,JSON.stringify({verifier,state,language:lang,until:Date.now()+600_000}));
  return CardService.newAuthorizationException().setAuthorizationUrl(authorize(config(),state,challenge))
    .setResourceDisplayName('Taskcup').throwException();
}

function credential(lang:Language) {
  const token=locked(()=>{
    const saved=currentToken();
    if (!saved?.refresh) return null;
    if (saved.expiresAt>Date.now()+60_000) return saved;
    try {
      const next=acceptToken(invoke(refresh(config(),saved.refresh)),true);
      props().setProperty(tokenKey,JSON.stringify(next));
      return next;
    } catch (error) {
      if (!(error instanceof ClientError) || ![400,401].includes(error.status)) throw error;
      props().deleteProperty(tokenKey);
      return null;
    }
  });
  return token?.access??authorization(lang);
}

function currentMessage(event:GmailAddonEvent) {
  if (!event.gmail) throw new ClientError(400);
  try {
    GmailApp.setCurrentMessageAccessToken(event.gmail.accessToken);
    const message=GmailApp.getMessageById(event.gmail.messageId);
    return {subject:message.getSubject(),body:message.getPlainBody()};
  } catch {throw new ClientError(403);}
}

function reply(text:string,updated?:unknown) {
  const response=CardService.newActionResponseBuilder().setNotification(CardService.newNotification().setText(text));
  if (updated) response.setNavigation(CardService.newNavigation().updateCard(updated));
  return response.build();
}

export function taskcupHome(event:GmailAddonEvent) {
  const text=messages[locale(event)];
  const section=CardService.newCardSection().addWidget(note(text.openMessage));
  if (currentToken()) section.addWidget(button(text.disconnect,handle('taskcupDisconnect')));
  return card(section);
}

function messageCard(event:GmailAddonEvent) {
  const lang=locale(event),text=messages[lang],access=credential(lang);
  const message=currentMessage(event);
  const cursor=param(event,'cursor');
  const page=parsedPage(invoke(projects(cursor),access),parsedProject);
  const submission=nonce();
  const existing=event.commonEventObject?.formInputs;
  const section=CardService.newCardSection().addWidget(formField('subject',text.subject,
    existing?.subject?input(event,'subject'):subjectText(message.subject)||text.noSubject))
    .addWidget(formField('body',text.body,existing?.body?input(event,'body'):bodyText(message.body),true));
  if (page.items.length) {
    const select=CardService.newSelectionInput().setType(CardService.SelectionInputType.DROPDOWN)
      .setFieldName('project').setTitle(text.project).addItem(text.chooseProject,'-',true);
    for (const project of page.items) select.addItem(project.key+' · '+project.name,project.id,false);
    section.addWidget(select).addWidget(button(text.create,handle('taskcupSubmit',{kind:'create',submission})
      .addRequiredWidget('project').addRequiredWidget('subject')));
  } else section.addWidget(note(text.noProjects));
  if (page.nextCursor) section.addWidget(button(text.more,handle('taskcupProjects',{cursor:page.nextCursor})));
  if (cursor) section.addWidget(button(text.chooseProject,handle('taskcupProjects')));
  section.addWidget(formField('issue',text.target,input(event,'issue')))
    .addWidget(button(text.comment,handle('taskcupSubmit',{kind:'comment',submission}).addRequiredWidget('issue')))
    .addWidget(button(text.disconnect,handle('taskcupDisconnect')));
  return card(section);
}

export function taskcupMessage(event:GmailAddonEvent) {
  const lang=locale(event);
  try {return messageCard(event);}
  catch (error) {
    if (!(error instanceof ClientError)) throw error;
    return card(CardService.newCardSection().addWidget(note(failure(lang,error.status))));
  }
}

export function taskcupProjects(event:GmailAddonEvent) {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(taskcupMessage(event))).build();
}

export function taskcupSubmit(event:GmailAddonEvent) {
  const lang=locale(event),text=messages[lang];
  try {
    const access=credential(lang);
    return locked(()=>{
      const submission=param(event,'submission')??'';
      if (!event.gmail || !/^[a-f\d]{64}$/i.test(submission)) throw new ClientError(400);
      const cache=CacheService.getUserCache();
      const previous=cache.get(submission)?.split(':');
      if (previous && isKey(previous[0])) return complete(previous[0],previous[1]==='hidden'?text.hidden:
        previous[1]==='comment'?text.saved:text.created,text.open,previous[1]==='hidden');
      const addComment=param(event,'kind')==='comment';
      const target=input(event,'issue').trim().toUpperCase();
      const subject=input(event,'subject'),body=input(event,'body');
      const projectId=addComment?parsedIssue(invoke(issue(target),access)).projectId:input(event,'project');
      const selectedRenderer=renderer(invoke(editorSettings(projectId),access),addComment?'comment':'description');
      const request=mailWrite({subject,body,renderer:selectedRenderer,...addComment?{issueKey:target}:{projectId}});
      const result=invoke(request,access);
      const created=addComment?{key:target,hidden:false}:createdIssue(result);
      cache.put(submission,created.key+':'+(created.hidden?'hidden':addComment?'comment':'create'),600);
      return complete(created.key,created.hidden?text.hidden:addComment?text.saved:text.created,text.open,created.hidden);
    });
  } catch (error) {
    if (!(error instanceof ClientError)) throw error;
    return reply(failure(lang,error.status));
  }
}

function complete(key:string,message:string,open:string,hidden:boolean) {
  const section=CardService.newCardSection().addWidget(note(key+' · '+message));
  if (!hidden) section.addWidget(CardService.newTextButton().setText(open)
    .setOpenLink(CardService.newOpenLink().setUrl(config().origin+'/browse/'+key)));
  return reply(message,card(section));
}

export function taskcupCallback(event:GmailAddonEvent) {
  const pending=props().getProperty(pendingKey);
  const attempt=pending?JSON.parse(pending) as {verifier:string;state:string;until:number;language:Language}:null;
  const lang=attempt?.language??'en';
  try {
    locked(()=>{
      if (!attempt || attempt.until<Date.now() || props().getProperty(pendingKey)!==pending) throw new ClientError(401);
      const c=config();
      const code=oauthCode(event.parameter??{},c.origin,attempt.state);
      props().deleteProperty(pendingKey);
      const token=acceptToken(invoke(exchange(c,code,attempt.verifier)),true);
      props().setProperty(tokenKey,JSON.stringify(token));
    });
    return HtmlService.createHtmlOutput('<p>'+messages[lang].connected+'</p>');
  } catch {
    return HtmlService.createHtmlOutput('<p>'+messages[lang].auth+'</p>');
  }
}

export function taskcupDisconnect(event:GmailAddonEvent) {
  const lang=locale(event),text=messages[lang];
  try {
    locked(()=>{
      const saved=currentToken();
      if (saved?.refresh) invoke(revoke(config(),saved.refresh));
      props().deleteProperty(tokenKey).deleteProperty(pendingKey);
    });
    return reply(text.signedOut,taskcupHome(event));
  } catch (error) {return reply(failure(lang,error instanceof ClientError?error.status:503));}
}
