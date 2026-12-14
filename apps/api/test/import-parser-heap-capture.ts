import {once} from 'node:events';
import type {TestContext} from 'node:test';
import workerThreads,{MessageChannel,Worker,type WorkerOptions} from 'node:worker_threads';
import type {WorkbookHeap} from './fixtures/import-parser-heap';

export function captureWorkbookHeap(t:TestContext) {
  const captures:Promise<WorkbookHeap>[] = [];
  t.mock.method(workerThreads,'Worker',class extends Worker {
    constructor(filename:string|URL,options?:WorkerOptions) {
      if (!/\/parser-child\.[jt]s$/u.test(String(filename))) {
        super(filename,options);
        return;
      }
      const {port1,port2} = new MessageChannel();
      const {workerData,transferList=[],execArgv=[]} = options ?? {};
      super(filename,{...options,
        workerData:{...(workerData as Record<string,unknown>),heapPort:port2},
        transferList:[...transferList,port2],
        execArgv:[...execArgv,'--require',require.resolve('./fixtures/import-parser-heap')],
      });
      const received = once(port1,'message').then(([heap]) => heap as WorkbookHeap);
      const closed = once(port1,'close').then(() => { throw new Error('Parser exited before reporting its workbook heap'); });
      const captured = Promise.race([received,closed]);
      void captured.catch(() => undefined);
      captures.push(captured);
    }
  });
  return captures;
}
