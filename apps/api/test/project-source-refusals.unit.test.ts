import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {warningCode} from '../src/modules/peer-sync/project-reports';

const providers=join(__dirname,'../src/modules/peer-sync/providers');
const sources=readdirSync(providers).map(name=>({name,text:readFileSync(join(providers,name),'utf8')}));

test('every cause a source gives for a refused write is kept by the report',()=>{
  const causes=sources.flatMap(({name,text})=>Array.from(text.matchAll(/writeRefused\('([^']+)'\)/gu),match=>({name,cause:match[1]!})));
  assert.ok(causes.length>0);
  for (const {name,cause} of causes) assert.match(cause,warningCode,name);
  assert.match('description:too-long:1048576:2000',warningCode);
});
