import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';

// A record identifier goes to the transfer report, its CSV file and the log. An address or an upload secret opens the file
// by itself, so a provider identifies such a file by a digest.
const identifier=/(?:\brejectedRecord\(|(?<![\w.])id:)\s*(?:[\w!?]+[.])*(?:secret|url|href|token|reference)\b/iu;

test('no source identifies a record by an address or an upload secret',()=>{
  const root=join(__dirname,'../src/modules/peer-sync/providers');
  const exposed=readdirSync(root).filter(name=>name.endsWith('.ts')).flatMap(name=>
    readFileSync(join(root,name),'utf8').split('\n').flatMap((line,index)=>identifier.test(line)?[name+':'+String(index+1)]:[]));
  assert.deepEqual(exposed,[]);
});
