import assert from 'node:assert/strict';
import {readdirSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {RichDocument} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {SourceDescription} from '../src/modules/peer-sync/project-source';
import {asanaNotes} from '../src/modules/peer-sync/providers/asana-rich-text';
import {azureDescription} from '../src/modules/peer-sync/providers/azure-devops-writeback';
import {githubBody} from '../src/modules/peer-sync/providers/github-writeback';
import {gitlabDescription} from '../src/modules/peer-sync/providers/gitlab-writeback';
import {linearAddress,linearText} from '../src/modules/peer-sync/providers/linear-text';
import {linearDescription} from '../src/modules/peer-sync/providers/linear-writeback';
import {mondayLongText} from '../src/modules/peer-sync/providers/monday-writeback';
import {redmineDescription} from '../src/modules/peer-sync/providers/redmine-writeback';
import {framedMarkdown} from '../src/modules/peer-sync/providers/writeback-text';
import {youtrackDescription} from '../src/modules/peer-sync/providers/youtrack-writeback';
import {lostMarkup} from '../src/modules/peer-sync/writeback-losses';
import {writebackDescription,writebackTitle} from '../src/modules/peer-sync/writeback-description';

// Every provider that writes a description back, with the function that renders it in the source's markup.
const writers:Record<string,(description:SourceDescription)=>string> = {
  asana:asanaNotes,
  'azure-devops':description=>azureDescription(description,'https://dev.azure.com/wh'),
  clickup:description=>framedMarkdown(description,[],[]),
  github:githubBody,
  gitlab:gitlabDescription,
  linear:linearDescription,
  monday:description=>mondayLongText(description)?.text??'',
  redmine:description=>redmineDescription(description,'markdown')+'\n'+redmineDescription(description,'textile'),
  trello:description=>framedMarkdown(description,[],[]),
  youtrack:youtrackDescription,
};

const taskcupAddresses=['/projects/SHOP/board','/issues?filter=17','/browse/SHOP-404','browse/SHOP-1','#comment-5','/api/projects/1/imported-issue-cards/2/SHOP-1'];
const link=(text:string,href:string)=>({type:'text',text,marks:[{type:'link',attrs:{href}}]});
const document:RichDocument={type:'doc',version:1,content:[{type:'paragraph',content:[
  ...taskcupAddresses.flatMap((href,index)=>[link('адрес '+String(index),href),{type:'text',text:'; '}]),
  link('спека','https://docs.example/spec'),{type:'text',text:'; '},link('почта','mailto:ops@example.com'),
]}]} as RichDocument;

test('every provider that writes descriptions back is checked for Taskcup addresses',()=>{
  const providers=readdirSync(join(__dirname,'../src/modules/peer-sync/providers'))
    .filter(name=>name.endsWith('-writeback.ts')).map(name=>name.slice(0,-'-writeback.ts'.length)).sort();
  assert.deepEqual(providers,Object.keys(writers).sort());
});

for (const [provider,write] of Object.entries(writers)) {
  test(provider+' receives no relative Taskcup address, only the link text and the addresses outside Taskcup',()=>{
    const written=write({document,files:new Map()});
    for (const href of taskcupAddresses) assert.ok(!written.includes(href),provider+' received '+href+' in '+written);
    for (let index=0;index<taskcupAddresses.length;index++) assert.match(written,new RegExp('адрес '+String(index),'u'));
    if (provider!=='monday') assert.match(written,/https:\/\/docs\.example\/spec/u);
  });
}

// The installation answers at its configured address; SHOP-2 came from the source, where its key is WH-7.
const site='3f0c1c0e-6a52-4a0c-9d4e-0d7d2c1b5a11';
const file='0b9d3c52-5a9e-4f0e-8a5b-9b6a3c1d2e4f';
const installation=(baseUrl='https://taskcup.example',source={provider:'youtrack',base:'https://youtrack.example'})=>({query:async(sql:string)=>({rows:
  sql.includes('admin_site_setting')?[{value:baseUrl}]:
  sql.includes('FROM peer_sites')?[source]:
  sql.includes('peer_sync_items')?[{id:file,remoteId:'74-1',reference:'66dbcd21ec5d24ed6ea225176098d52b',name:'scan.png',mediaType:'image/png'}]:
  sql.includes('WITH keys')?[{card:false,key:'SHOP-2',id:'2-42',remoteKey:source.provider==='linear'?'SHOP-2':'WH-7'}]:[]})}) as unknown as PoolClient;
const paragraph=(...content:object[])=>({type:'paragraph',content});
const sent=(content:object[],baseUrl?:string)=>writebackDescription(installation(baseUrl),site,'binding',
  {description:'',plain:false,document:{type:'doc',version:1,content} as RichDocument});

const ownAddresses=['https://taskcup.example/browse/SHOP-404','https://taskcup.example/projects/SHOP/board?token=1','HTTPS://TaskCup.Example/issues/7#c',
  'http://taskcup.example/browse/SHOP-9','https://taskcup.example:443/reports','//taskcup.example/inbox','https://taskcup.example./backlog',
  'https://olga@taskcup.example/profile','webcal://taskcup.example/calendar/9d0c.ics','https://taskcup.example'];
const foreignAddresses=['https://taskcup.example.org/browse/SHOP-1','https://my-taskcup.example/browse/SHOP-1','https://taskcup.example:8443/grafana',
  'https://docs.taskcup.example/browse'];

for (const [provider,write] of Object.entries(writers)) {
  test(provider+' receives no address of this installation as a link, as its label or as plain text',async()=>{
    for (const address of ownAddresses) {
      const description=await sent([paragraph(link('по ссылке',address),{type:'text',text:'; '},link(address,address),{type:'text',text:'; см. '+address+', затем пломбы'}),
        {type:'codeBlock',content:[{type:'text',text:'curl '+address}]},
        {type:'expand',attrs:{title:'Из '+address},content:[paragraph({type:'text',text:'('+address+')'})]}]);
      const written=write(description);
      assert.doesNotMatch(written,/taskcup\\?\.example/iu,provider+' received '+address);
      for (const kept of ['по ссылке','затем пломбы','curl']) assert.ok(written.includes(kept),provider+' lost '+kept+' in '+written);
    }
  });

  test(provider+' receives a linked source issue by its source address and keeps addresses of other hosts',async()=>{
    const own='https://TASKCUP.example/browse/SHOP-2';
    const written=write(await sent([paragraph(link('поставка',own),{type:'text',text:'; '+own+'; '},
      ...foreignAddresses.flatMap(address=>[link(address,address),{type:'text',text:' '}]))]));
    assert.match(written,/https:\/\/youtrack\.example\/issue\/WH-7/u);
    assert.doesNotMatch(written,/SHOP-2/u);
    for (const address of foreignAddresses) assert.ok(written.includes(address),provider+' lost '+address+' in '+written);
  });
}

test('a file link with the host of this installation becomes the file the source holds',async()=>{
  const path='/api/issues/SHOP-2/attachments/'+file;
  const [absolute,relative]=await Promise.all(['https://taskcup.example'+path,path].map(href=>sent([paragraph(link('скан',href))])));
  assert.equal(gitlabDescription(absolute!),'[скан](/uploads/66dbcd21ec5d24ed6ea225176098d52b/scan.png)');
  for (const [provider,write] of Object.entries(writers)) {
    const outcome=(description:SourceDescription)=>{
      try {return write(description);} catch (error) {return (error as Error).message;}
    };
    assert.equal(outcome(absolute!),outcome(relative!),provider);
  }
});

test('an installation on its own port is told apart from other services of the host',async()=>{
  const description=await sent([paragraph({type:'text',text:'http://wh.test:5173/browse/SHOP-404 wh.test:5173/inbox http://wh.test:9000/metrics'})],'http://wh.test:5173');
  assert.equal(youtrackDescription(description),'SHOP-404 … http://wh.test:9000/metrics');
});

test('a title loses the address of this installation in the same way',async()=>{
  const title=(text:string)=>writebackTitle(installation(),site,text);
  assert.equal(await title('Дубль https://taskcup.example/browse/SHOP-404, закрыть'),'Дубль SHOP-404, закрыть');
  assert.equal(await title('Дубль https://taskcup.example/browse/SHOP-2'),'Дубль https://youtrack.example/issue/WH-7');
  assert.equal(await title('Открыть taskcup.example/boards/4'),'Открыть …');
  const plain='Отгрузка 12/16, ops@taskcup.example, https://docs.example/spec';
  assert.equal(await title(plain),plain);
});

test('blocks a source renders around its description are matched after the same replacement',async()=>{
  const tail=[paragraph(link('Задача','https://taskcup.example/browse/SHOP-404'))] as never;
  const description=await sent([paragraph({type:'text',text:'Сверить'}),...tail as object[]]);
  assert.equal(framedMarkdown(description,[],tail),'Сверить');
});

const strong=(text:string)=>({type:'text',text,marks:[{type:'strong'}]});

for (const [provider,write] of Object.entries(writers)) {
  test(provider+' receives no address of this installation that other text surrounds or formatting splits',async()=>{
    const own='https://taskcup.example/projects/SHOP?token=1';
    const written=write(await sent([
      paragraph(link('перевод','https://translate.example/?u='+own),{type:'text',text:' и '},link('сводка','https://docs.example/go?to='+encodeURIComponent(own)+'&lang=ru')),
      paragraph({type:'text',text:'Доска https://'},strong('taskcup'),{type:'text',text:'.example/projects/SHOP?token=1 открыта'}),
      paragraph(strong('Адрес'),{type:'text',text:'taskcup.example/inbox, '},strong('далее'),{type:'text',text:'taskcup.example'}),
      {type:'codeBlock',content:[{type:'text',text:'[https://docs.example/a]('+own+')'}]},
    ]));
    assert.doesNotMatch(written,/taskcup|token/iu,written);
    for (const kept of ['перевод','сводка','Доска','открыта','Адрес','далее','https://docs.example/a']) assert.ok(written.includes(kept),provider+' lost '+kept+' in '+written);
    if (provider!=='monday') for (const kept of ['translate.example','lang=ru']) assert.ok(written.includes(kept),provider+' lost '+kept+' in '+written);
  });
}

test('an issue address split by formatting still leads to the source issue',async()=>{
  const description=await sent([paragraph({type:'text',text:'Дубль https://taskcup.example/browse/'},strong('SHOP-2'),{type:'text',text:', закрыть'})]);
  assert.equal(youtrackDescription(description),'Дубль https://youtrack.example/issue/WH-7, закрыть');
});

test('a link to another Linear issue is the same one with and without the name of the issue',async()=>{
  const baseUrl='https://linear.app/acme';
  const lost=async(href:string)=>{
    const text='See [the delivery]('+href+')',read=linearText(text,{projectKey:'SHOP',baseUrl,isUpload:()=>false});
    const copy=await writebackDescription(installation(undefined,{provider:'linear',base:baseUrl}),site,'binding',{description:'',plain:false,document:read.document!});
    return lostMarkup({markup:'markdown',text,address:linearAddress(baseUrl)},copy);
  };
  assert.deepEqual(await lost(baseUrl+'/issue/SHOP-2/count-the-stock'),[]);
  assert.deepEqual(await lost(baseUrl+'/issue/SHOP-2'),[]);
  assert.deepEqual(await lost(baseUrl+'/issue/SHOP-2/count-the-stock#comment-4f5e'),['description:source-markup'],'a comment is another place');
});
