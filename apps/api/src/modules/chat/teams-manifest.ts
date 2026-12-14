import {Controller,Get,Header,Inject,Req,Res,StreamableFile} from '@nestjs/common';
import {taskcupRecord,localeDirection, idSchema,type AppLocale} from '@taskcup/shared';
import {randomBytes} from 'node:crypto';
import {crc32} from 'node:zlib';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {parse,Public,Require,UnscopedParams,type ActorRequest} from '../../core';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {ApiMediaType,ApiParam,ApiResponse} from '../../core/api-schema';
import {outboundUrl} from '../../core/outbound-policy';
import {ChatDirectory,chatMissing} from './directory';
import {preferredRequestLocale} from '../../core/request-locale';
import {chatCopy} from './locale';

const teamsScopes=['personal','team','groupChat'];
const teamsJs='https://res.cdn.office.net/teams-js/2.59.0/js/MicrosoftTeams.min.js';
const teamsJsIntegrity='sha384-uF/e/QuPrfS8PQH8Tn/GHTrmwnGuEB7wAGqVCVj8Y39Fgwsz86rr5w4sZ1EN1ewZ';
const taskcupOrigin=()=>outboundUrl(process.env.APP_ORIGIN??'http://localhost:5173');
const color=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAACdklEQVR42u3aQREAIRADQQzhCLUYAxuQ9FWNgez1jzHXPlJrwwgCQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQEoH4Mv5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAfw0AAPgAACBg6KQAMDQAABgaAAAMDQAAhgYAAEMDAIChAQDA0AAAYGgAADA0AAAYGgAAAAAAAAAAAAAAAAB4f2hPlAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADw6tBrUAAMDQAAhgYAAEMDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIDHcB7DAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACB3AUDuAoDcBQC5CwByFwDkLgDIXQCQuwAgdwFAABhaABhaABjaYzgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAvDr0GhQAQwMAgKEBAMDQAABgaAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACg8kFaywcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAPhrAADAB0AtAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQAJAAkACQABYAgBIAEgASABIAEgASABIAEgASABIAEgASABIAEgASABIH3TBaNWjtTdJ44DAAAAAElFTkSuQmCC','base64');
const outline=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAOklEQVR42u3WwQkAMAgEQftvOqlBEBJ1poJD9mEE8LNTqPeAiivOGZA9uQEi1IAGNKCBGf/AswGwwgXaETT2DvHCbQAAAABJRU5ErkJggg==','base64');

function manifest(botId:string,language:AppLocale|undefined) {
  const site=taskcupOrigin();
  const words=chatCopy(language);
  const command=(verb:string,description:string)=>({title:'/taskcup '+verb,description});
  return {
    $schema:'https://developer.microsoft.com/json-schemas/teams/v1.17/MicrosoftTeams.schema.json',
    manifestVersion:'1.17',version:'1.0.0',id:botId,
    developer:{name:'Taskcup',websiteUrl:site.href,privacyUrl:new URL('/api/chat/teams/tab#privacy',site).href,
      termsOfUseUrl:new URL('/api/chat/teams/tab#privacy',site).href},
    name:{short:'Taskcup'},
    description:{short:words.manifestShort,full:words.manifestFull},
    icons:{color:'color.png',outline:'outline.png'},
    accentColor:'#2D5CC2',validDomains:[site.hostname],defaultInstallScope:'personal',
    bots:[{botId,scopes:teamsScopes,commandLists:[
      {scopes:['personal'],commands:[
        command('help',words.manifestHelp),
        command('link',words.manifestLink),
      ]},
      {scopes:['team','groupChat'],commands:[command('channel',words.manifestChannel)]},
    ]}],
    staticTabs:[
      {entityId:'conversations',scopes:['personal']},
      {entityId:'taskcup',name:'Taskcup',scopes:teamsScopes,websiteUrl:new URL('/profile/chat',site).href,
        contentUrl:new URL('/api/chat/teams/tab',site).href},
    ],
    composeExtensions:[{botId,commands:[{id:'taskcupCreate',type:'action',fetchTask:true,
      title:words.teamsCreate,description:words.manifestAction,
      context:['message','compose','commandBox'],
    }],messageHandlers:[{type:'link',value:{domains:[site.hostname]}}]}],
  };
}

// App packages contain three small stored entries. Names are fixed and ASCII.
function packageZip(entries:ReadonlyArray<readonly [string,Buffer]>) {
  const files:Buffer[]=[];
  const directory:Buffer[]=[];
  let offset=0;
  for (const [file,data] of entries) {
    const name=Buffer.from(file,'ascii');
    const checksum=crc32(data);
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(33,12);
    local.writeUInt32LE(checksum,14);
    local.writeUInt32LE(data.length,18);
    local.writeUInt32LE(data.length,22);
    local.writeUInt16LE(name.length,26);
    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);
    central.writeUInt16LE(20,4);
    local.copy(central,6,4,28);
    central.writeUInt32LE(offset,42);
    files.push(local,name,data);
    directory.push(central,name);
    offset+=local.length+name.length+data.length;
  }
  const listing=Buffer.concat(directory);
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(entries.length,8);
  end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(listing.length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...files,listing,end]);
}

@Controller('admin/chat/installations/:chatInstallationId/teams')
@Require('chat.admin')
export class ChatTeamsManifest {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory) {}

  @Get('manifest')
  @UnscopedParams('chatInstallationId')
  @Header('Cache-Control','no-store')
  @ApiResponse(taskcupRecord(z.string(),z.unknown()))
  async plan(@Req() req:ActorRequest,@ApiParam('chatInstallationId',idSchema) raw:unknown) {
    const app=await this.directory.installation(parse(idSchema,raw));
    if (app.provider!=='teams') throw chatMissing();
    return manifest(app.appId,req.actor.language);
  }

  @Get('package')
  @UnscopedParams('chatInstallationId')
  @Header('Cache-Control','no-store')
  @ApiMediaType('application/zip')
  @ManualReadQuota()
  @ApiResponse(z.string())
  async download(@Req() req:ActorRequest,@ApiParam('chatInstallationId',idSchema) raw:unknown) {
    const entries=await chargeRead(req,async ()=>[
      ['manifest.json',Buffer.from(JSON.stringify(await this.plan(req,raw),null,2),'utf8')],['color.png',color],['outline.png',outline],
    ] as const,{rows:value=>value.length});
    const zip=packageZip(entries);
    return new StreamableFile(zip,{type:'application/zip',disposition:'attachment; filename="taskcup-teams.zip"'});
  }
}

@Controller('chat/teams/tab')
export class ChatTeamsTab {
  constructor(@Inject(ChatDirectory) private readonly directory:ChatDirectory) {}

  @Get()
  @Public()
  @ApiMediaType('text/html')
  @ApiResponse(z.string())
  @Header('Content-Type','text/html; charset=utf-8')
  @Header('Cache-Control','no-store')
  @Header('Vary','Accept-Language')
  async page(@Req() req:Request,@Res({passthrough:true}) res:Response) {
    const language=preferredRequestLocale(req) ?? await this.directory.siteLanguage();
    const words=chatCopy(language);
    const direction=localeDirection(language);
    const nonce=randomBytes(16).toString('base64');
    res.setHeader('Content-Language',language);
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy',[
      "default-src 'none'","script-src 'nonce-"+nonce+"' "+teamsJs,"style-src 'nonce-"+nonce+"'",
      "base-uri 'none'","form-action 'none'",
      'frame-ancestors https://teams.microsoft.com https://*.teams.microsoft.com https://teams.cloud.microsoft https://*.teams.cloud.microsoft',
    ].join('; '));
    return `<!doctype html>
<html lang="${language}" dir="${direction}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${words.tabTitle}</title>
  <style nonce="${nonce}">
    :root { color-scheme:light dark; font:14px/1.5 system-ui,sans-serif }
    body { margin:0; background:Canvas; color:CanvasText }
    main { margin:0 auto; max-width:38rem; padding:clamp(1rem,4vw,2rem) }
    h1 { font-size:1.5rem; margin:0 0 .5rem; line-height:1.25 }
    p { margin:0 0 1rem; max-width:58ch }
    nav { display:flex; flex-wrap:wrap; gap:.5rem; margin:1.25rem 0 }
    a { color:LinkText; padding:.5rem .875rem; border:1px solid currentColor; border-radius:.4rem }
    a:focus-visible { outline:2px solid LinkText; outline-offset:2px }
  </style>
</head>
<body>
  <main>
    <h1>${words.tabTitle}</h1>
    <p>${words.tabIntro}</p>
    <p>${words.tabBrief}</p>
    <nav>
      <a href="/" target="_blank" rel="noopener noreferrer">${words.tabOpen}</a>
      <a href="/profile/chat" target="_blank" rel="noopener noreferrer">${words.tabSettings}</a>
    </nav>
    <p id="privacy">${words.tabPrivacy}</p>
  </main>
  <script nonce="${nonce}">
    if (window.parent !== window) {
      const sdk = document.createElement('script')
      sdk.src = '${teamsJs}'
      sdk.integrity = '${teamsJsIntegrity}'
      sdk.crossOrigin = 'anonymous'
      sdk.onload = () => window.microsoftTeams?.app.initialize().catch(() => {})
      document.head.append(sdk)
    }
  </script>
</body>
</html>`;
  }
}
