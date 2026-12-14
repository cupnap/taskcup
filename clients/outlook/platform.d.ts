interface OutlookAsync<T> {status:'succeeded'|'failed';value:T}
interface OutlookItem {
  itemId:string;
  itemType:string;
  subject:string;
  body:{getAsync(type:'text',callback:(result:OutlookAsync<string>)=>void):void};
}
interface OutlookDialog {
  close():void;
  addEventHandler(kind:string,callback:(event:{message?:string;origin?:string;error?:number})=>void):void;
}
declare const Office:{
  onReady(callback:()=>void):void;
  EventType:{DialogMessageReceived:string;DialogEventReceived:string};
  context:{
    displayLanguage:string;
    mailbox:{item?:OutlookItem};
    ui:{
      displayDialogAsync(url:string,options:{displayInIframe:boolean},callback:(result:OutlookAsync<OutlookDialog>)=>void):void;
      messageParent(message:string,options:{targetOrigin:string}):void;
    };
  };
};
declare const TASKCUP_OUTLOOK_ORIGIN:string;
declare const TASKCUP_OUTLOOK_CLIENT_ID:string;
