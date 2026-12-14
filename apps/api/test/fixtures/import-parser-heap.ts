import {runInNewContext} from 'node:vm';
import {getHeapStatistics,setFlagsFromString} from 'node:v8';
import {workerData,type MessagePort} from 'node:worker_threads';
import {Client} from 'pg';

export type WorkbookHeap = Record<'startup'|'sharedStrings'|'board'|'updates'|'pages'|'validation',number>;

const checkpoints:[string,keyof WorkbookHeap][] = [
  ['CREATE TEMP TABLE import_prepared_items','startup'],
  ['CREATE TEMP TABLE import_workbook_issues','sharedStrings'],
  ['CREATE TEMP TABLE import_workbook_updates','board'],
  ['CREATE TEMP TABLE import_workbook_pages','updates'],
  ['SELECT line,value,page FROM import_workbook_pages','pages'],
  ['CREATE TEMP TABLE import_unique_refs','validation'],
];

// Node rejects --expose-gc in Worker.execArgv. Only this test preload calls GC.
setFlagsFromString('--expose_gc');
const collect = runInNewContext('gc') as () => void;
setFlagsFromString('--no-expose_gc');

const {heapPort} = workerData as {heapPort:MessagePort};
const heap:Partial<WorkbookHeap> = {};
const query = Client.prototype.query as (...args:unknown[])=>unknown;
(Client.prototype as unknown as {query:unknown}).query = function (this:Client,sql:unknown,...args:unknown[]) {
  if (typeof sql === 'string') {
    const phase = checkpoints.find(([prefix]) => sql.startsWith(prefix))?.[1];
    if (phase && heap[phase] === undefined) {
      collect();
      collect();
      heap[phase] = getHeapStatistics().used_heap_size;
      if (phase === 'validation') heapPort.postMessage(heap);
    }
  }
  return query.call(this,sql,...args);
};
