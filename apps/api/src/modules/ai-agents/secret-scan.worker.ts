import {parentPort} from 'node:worker_threads';
import {scanSecrets, type ScanRequest} from './secret-scan';

parentPort!.on('message', ({id, request}: {id: number; request: ScanRequest}) => {
  parentPort!.postMessage({id, results: scanSecrets(request)});
});
