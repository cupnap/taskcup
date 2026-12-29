import assert from 'node:assert/strict';
import test from 'node:test';
import {guardIssueInserts} from '../apps/api/test/large-dataset-guard.mjs';

function client(limit) {
  const sent = [];
  class Client {
    query(config, values, callback) {
      sent.push(config);
      const result = {rowCount: this.rows};
      if (callback) callback(null, result);
      else return Promise.resolve(result);
    }
  }
  guardIssueInserts(Client, limit);
  const connection = rows => Object.assign(new Client(), {rows});
  return {sent, connection};
}

test('a large generated series is refused before it reaches the database', async () => {
  const {sent, connection} = client(1_000);
  const insert = 'INSERT INTO issues(number) SELECT n FROM ';
  await assert.rejects(connection(0).query(insert + 'generate_series(1,200_000) n'), /test-api-scale/);
  await assert.rejects(connection(0).query(insert + 'generate_series($1::int,$2) n', [1, 200_000]), /test-api-scale/);
  await assert.rejects(new Promise((resolve, reject) => {
    connection(0).query(insert + 'generate_series(1,$1) n', [200_000], error => error ? reject(error) : resolve());
  }), /test-api-scale/);
  assert.deepEqual(sent, []);
});

test('portions from several connections add up to one limit', async () => {
  const {sent, connection} = client(1_000);
  const insert = 'INSERT INTO issues(number) SELECT n FROM source';
  await connection(600).query(insert);
  await assert.rejects(connection(600).query(insert), /creates 1200 issues/);
  await assert.rejects(connection(1).query(insert), /creates 1200 issues/);
  assert.equal(sent.length, 2);
});

test('ordinary work passes unchanged', async () => {
  const {sent, connection} = client(1_000);
  const c = connection(5);
  assert.equal((await c.query('INSERT INTO issues(number) SELECT n FROM generate_series(1,5) n')).rowCount, 5);
  await c.query('INSERT INTO issue_comments SELECT n FROM generate_series(1,200000) n');
  await c.query({text: 'SELECT count(*) FROM issues'});
  await new Promise((resolve, reject) => c.query('INSERT INTO issues(number) VALUES (1)', [], error => error ? reject(error) : resolve()));
  assert.equal(sent.length, 4);
});
