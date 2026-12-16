import {test} from 'node:test';
import assert from 'node:assert/strict';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';

test('issue cards publish only the key regardless of site, project or cached title',()=>{
  const baseUrl='https://shipping.example';
  for (const host of [baseUrl,'https://factory.example']) for (const key of ['SHIP-2','ITEM-3']) {
    const data={name:'Closed review',url:host+'/browse/'+key};
    const card={type:'blockCard',attrs:{data}};
    const converted=convertAdf({type:'doc',version:1,content:[card]},{baseUrl,projectKey:'SHIP'});
    assert.equal(converted.text,key);
    assert.doesNotMatch(JSON.stringify(converted.document),/Closed review/);
  }
});

test('a same-site issue card opens through its transfer so an unrelated local number cannot supply its title',()=>{
  const baseUrl='https://shipping.example';
  const context={baseUrl,projectKey:'SHIP',cardPath:'/api/projects/source-project/imported-issue-cards/source-site/'};
  const converted=convertAdf({type:'doc',version:1,content:[{type:'blockCard',attrs:{url:baseUrl+'/browse/SHIP-14'}}]},context);
  assert.ok(JSON.stringify(converted.document).includes(context.cardPath+'SHIP-14'));
});

test('ordinary Jira links keep direct project URLs when the local key matches',()=>{
  const baseUrl='https://shipping.example';
  const context={baseUrl,projectKey:'SHIP',targetKey:'SHIP',cardPath:'/api/projects/source-project/imported-issue-cards/source-site/'};
  const link={type:'text',text:'Waybill',marks:[{type:'link',attrs:{href:baseUrl+'/browse/SHIP-14'}}]};
  const converted=convertAdf({type:'doc',version:1,content:[{type:'paragraph',content:[link]}]},context);
  assert.ok(JSON.stringify(converted.document).includes('"/browse/SHIP-14"'));
});
