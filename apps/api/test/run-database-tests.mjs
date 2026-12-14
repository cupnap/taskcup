import { run } from 'node:test';
import { tap } from 'node:test/reporters';
import { usesDatasetCache } from './database-test-file.mjs';

const [workers, ...args] = process.argv.slice(2);
const concurrency = Number(workers);
if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw Error('Test concurrency must be a positive integer');
const files = args.filter(arg => !arg.startsWith('-'));
const flags = args.filter(arg => arg.startsWith('-'));
if (!files.length) throw Error('No test files selected');

// Spread dataset files among ordinary files so lease waits do not fill all slots.
const affinity = await Promise.all(files.map(usesDatasetCache));
const datasetFiles = files.filter((_, index) => affinity[index]);
const ordinaryFiles = files.filter((_, index) => !affinity[index]);
const orderedFiles = datasetFiles.flatMap((file, index) => [
  file,
  ...ordinaryFiles.slice(
    Math.floor(index * ordinaryFiles.length / datasetFiles.length),
    Math.floor((index + 1) * ordinaryFiles.length / datasetFiles.length),
  ),
]);

// The runner has no database lease. Only its test-file children import the lease module.
delete process.env.DATABASE_URL;
delete process.env.TEST_DB_LEASE;
process.env.TEST_DB_DATASET_CLUSTERS ||= concurrency >= 4 ? '2' : '1';
const tests = run({
  concurrency,
  files: datasetFiles.length ? orderedFiles : files,
  execArgv: ['--import', 'tsx', '--import', './test/database-lease.mjs', ...flags],
});
tests.on('test:fail', () => { process.exitCode = 1; });
tests.compose(tap).pipe(process.stdout);
