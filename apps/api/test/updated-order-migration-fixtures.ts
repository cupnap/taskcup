import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Pool} from 'pg';
import {concurrentIndexSteps} from '../src/concurrent-migration.cjs';

export async function applyPreview(pool:Pool,...names:string[]) {
  for (const name of names) {
    const sql = await readFile(join(__dirname,'fixtures/updated-order-migrations',name),'utf8');
    if (name.endsWith('_concurrent.sql')) {
      for (const {statement} of concurrentIndexSteps(sql,name)) await pool.query(statement);
    } else await pool.query(sql);
    await pool.query('INSERT INTO taskcup_migrations(name) VALUES($1)',[name]);
  }
}
