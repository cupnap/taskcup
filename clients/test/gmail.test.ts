import assert from 'node:assert/strict';
import test from 'node:test';

const origin='https://taskcup.example.test';
const clientId='00000000-0000-4000-8000-000000000001';
const projectId='00000000-0000-4000-8000-000000000007';
const access='toa_'+'y'.repeat(43);
const refresh='tor_'+'z'.repeat(43);

test('Gmail posts the selected message once through a scoped Taskcup credential — https://developers.google.com/workspace/add-ons/gmail/extending-message-ui',async t=>{
  const stored=new Map<string,string>([[
    'taskcup.token:'+origin+'|'+clientId,
    JSON.stringify({access,refresh,expiresAt:Date.now()+3600000}),
  ]]);
  const cached=new Map<string,string>();
  const writes:unknown[]=[];
  const links:string[]=[];
  const notices:string[]=[];
  const inputValues:string[]=[];
  const actions:string[]=[];
  let locked=false;
  let readable=true;
  const widget={
    setTitle:()=>widget,addWidget:()=>widget,setHeader:()=>widget,addSection:()=>widget,
    setText:(value:string)=>{notices.push(value);return widget;},
    setValue:(value:string)=>{inputValues.push(value);return widget;},
    setUrl:(value:string)=>{links.push(value);return widget;},
    setNotification:()=>widget,setOpenLink:()=>widget,setNavigation:()=>widget,
    updateCard:()=>widget,build:()=>({card:true}),
    setMultiline:()=>widget,setFieldName:()=>widget,setType:()=>widget,addItem:()=>widget,
    setFunctionName:(name:string)=>{actions.push(name);return widget;},
    setParameters:()=>widget,addRequiredWidget:()=>widget,setOnClickAction:()=>widget,
  };
  const response=(status:number,payload:unknown)=>({getResponseCode:()=>status,getContentText:()=>JSON.stringify(payload)});
  const mocks={
    TASKCUP_GMAIL_ORIGIN:origin,
    TASKCUP_GMAIL_CLIENT_ID:clientId,
    CardService:{
      ...Object.fromEntries(['newCardBuilder','newCardSection','newCardHeader','newTextParagraph','newTextButton',
        'newNotification','newActionResponseBuilder','newOpenLink','newNavigation','newTextInput','newAction','newSelectionInput']
        .map(name=>[name,()=>widget])),
      SelectionInputType:{DROPDOWN:'DROPDOWN'},
    },
    PropertiesService:{getUserProperties:()=>({
      getProperty:(key:string)=>stored.get(key)??null,
    })},
    CacheService:{getUserCache:()=>({get:(key:string)=>cached.get(key)??null,put:(key:string,value:string)=>cached.set(key,value)})},
    LockService:{getUserLock:()=>({
      tryLock:()=>{assert.equal(locked,false);locked=true;return true;},
      releaseLock:()=>{locked=false;},
    })},
    ScriptApp:{getScriptId:()=>clientId},
    Utilities:{getUuid:()=>'00000000-0000-4000-8000-000000000008'},
    GmailApp:{
      setCurrentMessageAccessToken:(token:string)=>assert.equal(token,'gmail-only-token'),
      getMessageById:(id:string)=>{
        assert.equal(id,'18c942b12e7efe32');
        if (!readable) throw new Error('provider response with private mail context');
        return {getSubject:()=>'Проверка партии 723',getPlainBody:()=>'Сбой выгрузки <критично>'};
      },
    },
    UrlFetchApp:{fetch:(url:string,options:{payload?:string;followRedirects:boolean;headers:Record<string,string>})=>{
      assert.equal(options.headers.Authorization,'Bearer '+access);
      assert.equal(options.followRedirects,false);
      if (url===origin+'/api/projects?limit=20') return response(200,{
        items:[{id:projectId,key:'SHIP',name:'Доставка'}],nextCursor:null,
      });
      if (url===origin+'/api/projects/'+projectId+'/editor-settings') return response(200,{renderers:{description:'rich',comment:'plain'}});
      if (url===origin+'/api/projects/'+projectId+'/issues') {
        writes.push(JSON.parse(options.payload??'') as unknown);
        return response(201,{key:'SHIP-12',hiddenBySecurity:true});
      }
      return response(404,{});
    }},
  };
  Object.assign(globalThis,mocks);
  t.after(()=>{
    for (const key of Object.keys(mocks)) delete (globalThis as Record<string,unknown>)[key];
  });
  const {taskcupMessage,taskcupSubmit}=await import('../gmail/main.ts');
  const event={
    gmail:{messageId:'18c942b12e7efe32',accessToken:'gmail-only-token'},
    commonEventObject:{
      userLocale:'ru-RU',
      parameters:{kind:'create',submission:'ad4fe7'.repeat(10)+'8eb1'},
      formInputs:{
        project:{stringInputs:{value:[projectId]}},
        subject:{stringInputs:{value:['Проверка партии 723']}},
        body:{stringInputs:{value:['Сбой выгрузки <критично>']}},
      },
    },
  };
  assert.deepEqual(taskcupMessage({gmail:event.gmail,commonEventObject:{userLocale:'ru-RU'}}),{card:true});
  assert.deepEqual(inputValues,['Проверка партии 723','Сбой выгрузки <критично>','']);
  assert.deepEqual(actions,['taskcupSubmit','taskcupSubmit','taskcupDisconnect']);
  notices.length=0;
  assert.deepEqual(taskcupSubmit(event),{card:true});
  assert.deepEqual(taskcupSubmit(event),{card:true});
  assert.deepEqual(writes,[{
    title:'Проверка партии 723',
    description:{type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Сбой выгрузки <критично>'}]}]},
  }]);
  assert.deepEqual(links,[]);
  assert.equal(notices.length,4);
  assert.ok(notices.every(value=>value.includes('Доступ к ней ограничен уровнем безопасности')));
  readable=false;
  notices.length=0;
  assert.deepEqual(taskcupMessage({gmail:event.gmail,commonEventObject:{userLocale:'ru-RU'}}),{card:true});
  assert.deepEqual(notices,['Taskcup запретил это действие.']);
});
