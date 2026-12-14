import assert from 'node:assert/strict';
import { randomUUID } from "node:crypto";
import { Logger, type ArgumentsHost } from "@nestjs/common";
import { DatabaseError } from "pg";
import { ApiFilter } from "../src/core/errors";
import { test } from 'node:test';
import { clientFamily } from '../src/core/audit';

const agents: [string|undefined,string][] = [
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.2277.83','Edg/121.0.2277.83'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0','OPR/106.0.0.0'],
  ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 YaBrowser/24.1.0.0 Safari/537.36','YaBrowser/24.1.0.0'],
  ['Mozilla/5.0 (Macintosh; Intel Mac OS X 13_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15','Safari/17.1'],
  ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1','Safari/17.2'],
  ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36','Chrome/120.0.0.0'],
  ['Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:122.0) Gecko/20100101 Firefox/122.0','Firefox/122.0'],
  ['curl/8.7.1','curl/8.7.1'],
  ['python-requests/2.31.0','python-requests/2.31.0'],
  ['node','node'],
  ['Go-http-client/1.1','Go-http-client/1.1'],
  ['Wget/1.21.3 (linux-gnu)','Wget/1.21.3'],
  ['PostmanRuntime/7.36.3','PostmanRuntime/7.36.3'],
  ['HTTPie/3.2.1','HTTPie/3.2.1'],
  ['Version/17.1 WarehouseAgent/0.4.5','other'],
  ['curl/8.7.1-internal-secret','other'],
  [undefined,'other'],
];

test('client user agents retain only the recognized product and numeric version', async t => {
  for (const [header,expected] of agents)
    await t.test(expected, () => assert.equal(clientFamily(header),expected));
});

test('unexpected PostgreSQL errors log only class, SQLSTATE and source frames', t => {
  const sentinel = 'private-payload-' + randomUUID();
  const error = new DatabaseError('Invalid row: '+sentinel+'\n    at /work/'+sentinel+'.ts:1:1', 0, 'error');
  error.code = '23514';
  error.detail = 'query values: '+sentinel;
  const log = t.mock.method(Logger, 'error', () => {});
  const reply = {status: (status: number) => { assert.equal(status,500); return reply; },
    json: (body: unknown) => assert.deepEqual(body,{error:{code:'INTERNAL_ERROR',message:'Internal server error'}})};
  const host = {switchToHttp: () => ({
    getResponse: () => reply,
    getRequest: () => ({route:{path:'/projects/:projectId'},url:'/projects/'+sentinel}),
  })} as unknown as ArgumentsHost;
  new ApiFilter().catch(error,host);
  assert.equal(log.mock.callCount(),1);
  const first = log.mock.calls[0] as unknown as {arguments:[{
    status:number; route:string; errorClass:string; code:string; frames:string[];
  }]};
  const [record] = first.arguments;
  assert.ok(!JSON.stringify(record).includes(sentinel));
  assert.equal(record.status,500);
  assert.equal(record.route,'/projects/:projectId');
  assert.equal(record.errorClass,'DatabaseError');
  assert.equal(record.code,'23514');
  assert.ok(record.frames.some(frame=>/audit-diagnostics\.unit\.test\.ts:\d+:\d+$/.test(frame)));
});

test('SQLSTATE establishes a safe database failure category for mapped requests', async t => {
  for (const [code,status,databaseFailure] of [
    ['40001',409,'databaseConflict'],
    ['55P03',503,'databaseTimeout'],
    ['57P02',503,'databaseConnection'],
  ] as const) {
    await t.test(code, async t => {
      const marker = 'private-payload-' + randomUUID();
      const error = new DatabaseError('Warehouse query failed: '+marker,0,'error');
      error.code = code;
      error.detail = 'Query values: '+marker;
      const log = t.mock.method(Logger,status < 500 ? 'warn' : 'error',()=>{});
      const reply = {
        setHeader: () => {},
        status: (actual: number) => { assert.equal(actual,status); return reply; },
        json: (body: unknown) => assert.ok(!JSON.stringify(body).includes(marker)),
      };
      const route = '/projects/:projectId/issues';
      const host = {switchToHttp:()=>({
        getResponse:()=>reply,
        getRequest:()=>({route:{path:route},url:'/projects/'+marker+'/issues'}),
      })} as unknown as ArgumentsHost;
      await new ApiFilter().catch(error,host);
      assert.equal(log.mock.callCount(),1);
      assert.deepEqual(log.mock.calls[0]?.arguments,[{status,route,databaseFailure},'API']);
    });
  }
});
