import assert from 'node:assert/strict';
import {test} from 'node:test';
import {applyFigmaEvent,decodeFigmaEvent,designFromUrl,previewUrl,type SyncState} from '../src/protocol.ts';

const designKey='FixtureDesignKey000001';
const passcode='secretpasscode';
const ready={
  event_type:'DEV_MODE_STATUS_UPDATE', file_key:designKey, node_id:'43:2',status:'READY_FOR_DEV',
  change_message:'New rectangle',related_links:[{
    id:1_000_000_000_000_000_000,name:'Issue BB-8',url:'https://issue-tracker.example.test/BB-8',node_id:'43:2',file_key:designKey,
  }],passcode,timestamp:'2025-05-14T23:28:40Z',triggered_by:{id:'000000000000000001',handle:'Example Designer'},webhook_id:'434',
};
const initial={linkedAt:Date.parse('2025-05-14T23:00:00Z'),changedAt:null,statusAt:null,status:null,unavailable:false} satisfies SyncState;

test('Figma design URLs are canonicalized and preview URLs never point to a caller-controlled origin (https://developers.figma.com/docs/embeds/embed-figma-file/)',()=>{
  const input='https://figma.com/file/'+designKey+'/Приёмка-складов?node-id=43-2&redirect=https%3A%2F%2Fevil.test';
  const design=designFromUrl(input);
  assert.deepEqual(design,{fileKey:designKey,nodeId:'43:2',url:'https://www.figma.com/design/'+designKey+'?node-id=43-2',
    globalId:'figma:'+designKey+':43:2'});
  assert.equal(previewUrl(design!,'dark'),'https://embed.figma.com/design/'+designKey+'?embed-host=taskcup&node-id=43-2&theme=dark');
  for (const url of ['https://figma.com.example/design/'+designKey,'https://figma.com@evil.test/design/'+designKey,
    'http://figma.com/design/'+designKey,'https://figma.com:8080/design/'+designKey,
    'https://figma.com/design/'+designKey+'?node-id=43-x','https://figma.com/design/'+designKey+'?node-id=43-2&node-id=1-2'])
    assert.equal(designFromUrl(url),null,url);
});

test('webhook accepts the documented Dev Mode event, numeric and string webhook IDs, and ignores Figma PII (https://developers.figma.com/docs/rest-api/webhooks-events/)',()=>{
  assert.deepEqual(decodeFigmaEvent(ready,passcode),{
    kind:'status', fileKey:designKey, nodeId:'43:2',status:'READY_FOR_DEV',time:Date.parse(ready.timestamp),
  });
  assert.deepEqual(decodeFigmaEvent({event_type:'PING',passcode,timestamp:'2020-02-23T20:27:16Z',webhook_id:22},passcode),{kind:'ping'});
  assert.deepEqual(decodeFigmaEvent({event_type:'PING',passcode,timestamp:'2020-02-23T20:27:16Z',webhook_id:1_000_000_000_000_000_000},passcode),{kind:'ping'});
  assert.equal(decodeFigmaEvent(ready,'wrong passcode'),null);
  for (const change of [{status:false},{file_key:9},{node_id:null},{webhook_id:'random'},{timestamp:'not-a-date'},{timestamp:'2025-02-31T01:00:00Z'}])
    assert.equal(decodeFigmaEvent({...ready,...change},passcode),null);
});

test('old or duplicate updates cannot overwrite current design status or trigger another file change',()=>{
  const status=decodeFigmaEvent(ready,passcode)!;
  const update=decodeFigmaEvent({
    event_type:'FILE_UPDATE',file_key:designKey,file_name:'Приёмка складов',passcode,
    timestamp:'2025-05-14T23:30:00Z',webhook_id:'22',
  },passcode)!;
  assert.strictEqual(applyFigmaEvent(initial,status,'55:20'),initial);
  const withStatus=applyFigmaEvent(initial,status,'43:2');
  assert.equal(withStatus.status,'READY_FOR_DEV');
  const changed=applyFigmaEvent(withStatus,update,'43:2');
  assert.equal(changed.changedAt,Date.parse('2025-05-14T23:30:00Z'));
  assert.strictEqual(applyFigmaEvent(changed,update,'43:2'),changed);
  const older=decodeFigmaEvent({...ready,status:'NONE',timestamp:'2025-05-14T23:27:00Z'},passcode)!;
  assert.strictEqual(applyFigmaEvent(changed,older,'43:2'),changed);
  assert.strictEqual(applyFigmaEvent({...initial,linkedAt:Date.parse('2025-05-15T00:00:00Z')},update,null).changedAt,null);
});
