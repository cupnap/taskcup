import assert from 'node:assert/strict';
import {test} from 'node:test';
import {pollInterval} from '../src/modules/peer-sync/project-polling';

const hour=3_600_000,day=24*hour;

test('live polling of any number of boards takes at most half of the daily calls, and never reads more often than every 30 seconds',()=>{
  for (const limit of [200,1000,10_000,25_000]) for (const boards of [1,2,7,60]) for (const connections of [1,2]) for (const scans of [2,7,45]) {
    if (connections>boards) continue;
    const interval=pollInterval({scans,others:0,boards,connections,limit},day);
    const spent=boards*scans*day/interval+2*connections;
    assert.ok(spent<=limit/2+1e-6,[limit,boards,connections,scans,spent].join());
    assert.ok(interval>=30_000);
  }
  assert.equal(pollInterval({scans:2,others:0,boards:1,connections:1,limit:25_000},day),30_000);
});

test('the calls a change costs delay the next round until the next day at most',()=>{
  const calls={scans:7,boards:1,connections:1,limit:200},quiet=pollInterval({...calls,others:0},day);
  assert.ok(quiet<2*hour);
  assert.equal(pollInterval({...calls,others:500},5*hour),5*hour);
  assert.equal(pollInterval({...calls,others:500},hour/2),quiet);
});
