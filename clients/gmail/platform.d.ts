interface GmailAddonEvent {
  gmail?:{accessToken:string;messageId:string};
  commonEventObject?:{
    userLocale?:string;
    parameters?:Record<string,string|undefined>;
    formInputs?:Record<string,{stringInputs?:{value:string[]}}>;
  };
  parameter?:Record<string,string|undefined>;
}
interface GmailWidget {
  setTitle(value:string):this;
  setText(value:string):this;
  setFieldName(value:string):this;
  setValue(value:string):this;
  setMultiline(value:boolean):this;
  setType(type:unknown):this;
  addItem(label:string,value:string,selected:boolean):this;
  setOpenLink(link:GmailWidget):this;
  setUrl(url:string):this;
  setOnClickAction(action:GmailWidget):this;
  setFunctionName(name:string):this;
  setParameters(parameters:Record<string,string>):this;
  addRequiredWidget(name:string):this;
  addWidget(widget:GmailWidget):this;
  setHeader(header:GmailWidget):this;
  addSection(section:GmailWidget):this;
  setAuthorizationUrl(url:string):this;
  setResourceDisplayName(name:string):this;
  throwException():never;
  setNotification(notification:GmailWidget):this;
  setNavigation(navigation:GmailWidget):this;
  updateCard(card:unknown):this;
  build():unknown;
}
declare const CardService:Record<
  'newCardBuilder'|'newCardSection'|'newCardHeader'|'newTextParagraph'|'newTextInput'|'newTextButton'|'newSelectionInput'|
  'newAction'|'newNotification'|'newActionResponseBuilder'|'newOpenLink'|'newNavigation'|'newAuthorizationException',
  ()=>GmailWidget
> & {SelectionInputType:{DROPDOWN:unknown}};
interface GmailProperties {
  getProperty(key:string):string|null;
  setProperty(key:string,value:string):GmailProperties;
  deleteProperty(key:string):GmailProperties;
}
declare const PropertiesService:{getUserProperties():GmailProperties};
declare const CacheService:{getUserCache():{get(key:string):string|null;put(key:string,value:string,seconds:number):void}};
declare const LockService:{getUserLock():{tryLock(ms:number):boolean;releaseLock():void}};
declare const Utilities:{
  getUuid():string;
  DigestAlgorithm:{SHA_256:unknown};
  computeDigest(algorithm:unknown,value:string):number[];
  base64EncodeWebSafe(digest:number[]):string;
};
interface GmailStateBuilder {
  withMethod(name:string):this;
  withTimeout(seconds:number):this;
  createToken():string;
}
declare const ScriptApp:{getScriptId():string;newStateToken():GmailStateBuilder};
declare const UrlFetchApp:{fetch(url:string,options:{
  method:'get'|'post';headers:Record<string,string>;contentType?:string;payload?:string;
  followRedirects:false;muteHttpExceptions:true;validateHttpsCertificates:true;
}):{getResponseCode():number;getContentText():string}};
declare const GmailApp:{
  setCurrentMessageAccessToken(token:string):void;
  getMessageById(id:string):{getSubject():string;getPlainBody():string};
};
declare const HtmlService:{createHtmlOutput(html:string):unknown};
declare const TASKCUP_GMAIL_ORIGIN:string;
declare const TASKCUP_GMAIL_CLIENT_ID:string;
