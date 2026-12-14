import type {WebhookPayload,WebhookTransport} from '@taskcup/shared';

type ChatTransport = Exclude<WebhookTransport,'webhook'>;
const names = {
  massExport:'Bulk export',
  massDelete:'Bulk deletion',
  suspiciousLogin:'Suspicious sign-in',
  permissionChange:'Permission change',
  dlp:'Sensitive content',
  controlsWeakened:'Security controls weakened',
} as const;

function dashboard(origin:string,id?:string) {
  const path = '/admin/security-detect'+(id?'/alerts/'+encodeURIComponent(id):'');
  return new URL(path,origin).toString();
}

export function securityChatPayload(transport:ChatTransport,event:Pick<WebhookPayload,'event'|'objects'>,origin:string) {
  const alerts = event.objects.filter(object=>object.kind==='security-alert');
  const entries = alerts.slice(0,10).map(({id,detection,severity,status})=>({
    text:names[detection]+' · '+severity+' · '+status,url:dashboard(origin,id),
  }));
  const heading = event.event==='webhook.test'?'Taskcup security delivery test':'Taskcup security alerts';
  const more = alerts.length-entries.length;
  if (transport==='slack') return {
    text:[heading,...entries.map(({text,url})=>'<'+url+'|'+text+'>'),...(more>0?['<'+dashboard(origin)+'|More alerts ('+more+')>']:[])].join('\n'),
    unfurl_links:false,unfurl_media:false,
  };
  return {
    type:'message',attachments:[{
      contentType:'application/vnd.microsoft.card.adaptive',contentUrl:null,content:{
        $schema:'http://adaptivecards.io/schemas/adaptive-card.json',type:'AdaptiveCard',version:'1.2',
        body:[{type:'TextBlock',text:heading,weight:'Bolder'},
          ...entries.map(({text,url})=>({type:'TextBlock',text:'['+text+']('+url+')',wrap:true})),
          ...(more>0?[{type:'TextBlock',text:'[More alerts ('+more+')]('+dashboard(origin)+')',wrap:true}]:[])],
      },
    }],
  };
}
