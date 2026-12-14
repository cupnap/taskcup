import {AsyncLocalStorage,AsyncResource} from 'node:async_hooks';
import {Pool} from 'pg';
import {ImportWorker} from '../src/modules/import/worker';
import {captureStatements} from './import-plan-capture';

const turns = new AsyncLocalStorage<{worked?:boolean}>();

export async function captureImportWorker<T>(work:()=>Promise<T>) {
  const prototype = ImportWorker.prototype as unknown as {transferBatch:()=>Promise<boolean>};
  const transfer = prototype.transferBatch;
  const connect = Pool.prototype.connect;
  prototype.transferBatch = function () {
    const turn:{worked?:boolean} = {};
    return turns.run(turn,async () => {
      turn.worked = await transfer.call(this);
      return turn.worked;
    });
  };
  Pool.prototype.connect = function (this:Pool,callback?:Parameters<typeof connect>[0]) {
    return callback ? connect.call(this,AsyncResource.bind(callback)) : Reflect.apply(connect,this,[]);
  } as typeof connect;
  try {
    const captured = await captureStatements(work,() => turns.getStore());
    return {...captured,statements:captured.statements.filter(({scope}) => (scope as {worked?:boolean}|undefined)?.worked)};
  } finally {
    prototype.transferBatch = transfer;
    Pool.prototype.connect = connect;
  }
}
