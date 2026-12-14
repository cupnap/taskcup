import { readFile } from 'node:fs/promises';

// Mark API files that clone large datasets. Keeping this at file scope preserves
// the whole-cluster lease for every fixture and background worker in the file.
export async function usesDatasetCache(file) {
  return (await readFile(file, 'utf8')).startsWith('// @dataset-cache\n');
}
