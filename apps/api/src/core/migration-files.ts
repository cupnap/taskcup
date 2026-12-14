import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { compareMigrations } from '../migration-order.cjs';

const defaultRoot = resolve(__dirname,'../../migrations');

export async function migrationFiles(root = defaultRoot) {
  const groups = await readdir(root);
  const files = await Promise.all(groups.map(async name =>
    (await readdir(join(root,name))).map(file => ({file,path:join(root,name,file)}))));
  return files.flat().sort((a,b) => compareMigrations(a.file, b.file));
}
