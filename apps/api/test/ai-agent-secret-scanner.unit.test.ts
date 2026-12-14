import assert from 'node:assert/strict';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {newPrintKey} from '../src/modules/ai-agents/secret-prints';
import {scanSecrets, type ScanRequest} from '../src/modules/ai-agents/secret-scan';
import {SecretScanner} from '../src/modules/ai-agents/secret-scanner';

const request = (owner: string, texts: string[], values = ['ghp_9Qk2vT7mZx4LrB8s']): ScanRequest => ({
  owner, key: newPrintKey(), current: values.map((value, index) => ['s' + index, value]), retired: [],
  items: texts.map(text => ({op: 'redact', text})),
});
const log = '2026-12-02 ERROR api/v1/orders?id=77 {"code":"E_TIMEOUT"} trace=4bf92f3577b34da6a3ce929d0e0e4736\n'.repeat(120).slice(0, 11_900);

test('A long history read in one project does not hold up a short check of another', async t => {
  const scanner = new SecretScanner();
  t.after(() => scanner.onModuleDestroy());
  const finished: string[] = [];
  const reads = Array.from({length: 4}, () => scanner.scan(request('ship', Array<string>(31).fill(log))).then(() => finished.push('ship')));
  const short = scanner.scan(request('depot', ['Проверь рампу 3.'])).then(result => { finished.push('depot'); return result; });
  assert.deepEqual(await short, ['Проверь рампу 3.']);
  await Promise.all(reads);
  assert.equal(finished[0], 'depot', finished.join(','));
});

class FaultyScanner extends SecretScanner {
  workers = 0;
  protected override readonly limits = {checkMs: 300, waitMs: 5_000};
  protected override createWorker() {
    this.workers++;
    return new Worker(`const {parentPort} = require('node:worker_threads');
      parentPort.on('message', ({id, request}) => {
        const texts = request.items.map(item => item.text);
        if (texts.includes('crash')) process.exit(1);
        if (texts.includes('hang')) for (;;);
        parentPort.postMessage({id, results: texts});
      });`, {eval: true});
  }
}

for (const fault of ['crash', 'hang']) test('A check that ends in a ' + fault + ' fails only its own request and the queue goes on', async t => {
  const scanner = new FaultyScanner();
  t.after(() => scanner.onModuleDestroy());
  const failed = assert.rejects(scanner.scan(request('ship', [fault])), {status: 429});
  const others = ['depot', 'ship', 'fleet'].map(owner => scanner.scan(request(owner, ['Проверь рампу 3.'])));
  await failed;
  assert.deepEqual(await Promise.all(others), Array(3).fill(['Проверь рампу 3.']));
  assert.equal(scanner.workers, 2);
});

test('A request waits for its turn only until the deadline and is then refused', async t => {
  class Waiting extends FaultyScanner {
    protected override readonly limits = {checkMs: 60_000, waitMs: 400};
  }
  const scanner = new Waiting();
  t.after(() => scanner.onModuleDestroy());
  const blocked = assert.rejects(scanner.scan(request('ship', ['hang'])), {status: 429});
  await assert.rejects(scanner.scan(request('depot', ['Проверь рампу 3.'])), {status: 429});
  await blocked;
});

test('An aborted request leaves the queue; a patient one waits beyond the limit', async t => {
  class Impatient extends SecretScanner {
    readonly posted: string[] = [];
    private held: (() => void)[] = [];
    protected override readonly limits = {checkMs: 60_000, waitMs: 200};
    release() { for (const send of this.held.splice(0)) send(); }
    protected override createWorker() {
      const worker = new Worker(`const {parentPort} = require('node:worker_threads');
        parentPort.on('message', ({id, request}) => parentPort.postMessage({id, results: request.items.map(item => item.text)}));`, {eval: true});
      const send = worker.postMessage.bind(worker);
      worker.postMessage = message => {
        this.posted.push((message as {request: ScanRequest}).request.items[0]!.text);
        this.held.push(() => { send(message); });
      };
      return worker;
    }
  }
  const scanner = new Impatient();
  t.after(() => scanner.onModuleDestroy());
  const client = new AbortController();
  const first = scanner.scan(request('ship', ['first']), {waitMs: null});
  const dropped = assert.rejects(scanner.scan(request('ship', ['dropped']), {signal: client.signal, waitMs: null}), {status: 429});
  const patient = scanner.scan(request('ship', ['patient']), {waitMs: null});
  await assert.rejects(scanner.scan(request('ship', ['hurried'])), {status: 429});
  client.abort();
  await dropped;
  await assert.rejects(scanner.scan(request('ship', ['late']), {signal: client.signal}), {status: 429});
  const timer = setInterval(() => scanner.release(), 20).unref();
  t.after(() => clearInterval(timer));
  assert.deepEqual([await first, await patient], [['first'], ['patient']]);
  assert.deepEqual(scanner.posted, ['first', 'patient']);
});

// 2.6 million matches took 793 MB.
test('Nested secret values in a text of zeros leave one merged match, not one match per position and value', () => {
  const values = Array.from({length: 20}, (_, index) => '0'.repeat(8 + index * 11));
  const retired = Array.from({length: 10}, () => values).flat();
  const before = process.memoryUsage().heapUsed;
  const results = scanSecrets({...request('ship', [], [...values, ...retired]), items: [
    {op: 'instructions', text: 'Нули ' + '0'.repeat(11_900) + '.'}, {op: 'redact', text: '0'.repeat(100_000)}, {op: 'contains', text: '0'.repeat(100_000)},
  ]});
  const grown = (process.memoryUsage().heapUsed - before) / 1_048_576;
  assert.deepEqual(results, ['Нули ….', '…', true]);
  assert.ok(grown < 100, 'the check kept ' + Math.round(grown) + ' MB');
});

test('A text whose check exceeds the work limit is reported as unchecked instead of being replaced', () => {
  // Every position shares its first eight characters with 440 values that differ later.
  const values = Array.from({length: 440}, (_, index) => 'a'.repeat(400) + index);
  const results = scanSecrets({...request('ship', [], values), items: [
    {op: 'instructions', text: 'a'.repeat(12_000)}, {op: 'redact', text: 'a'.repeat(12_000)}, {op: 'contains', text: 'a'.repeat(12_000)},
    {op: 'redact', text: 'Проверь рампу 3.'},
  ]});
  assert.deepEqual(results, [null, null, null, 'Проверь рампу 3.']);
});
