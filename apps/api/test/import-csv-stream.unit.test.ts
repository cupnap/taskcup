import assert from 'node:assert/strict';
import {test} from 'node:test';
import {streamCsv,type CsvSource} from '../src/modules/import/csv';

async function records(...chunks:string[]) {
  async function* input() { yield* chunks; }
  const rows:CsvSource['rows'] = [];
  for await (const batch of streamCsv(input(),';')) rows.push(...batch.rows);
  return rows;
}

test('CSV discards an oversized quoted field across a split CRLF and keeps the following row',async () => {
  assert.deepEqual(await records('Тема;Описание\r\nПервая;"'+'А'.repeat(270*1024)+'\r','\nМаршрут;Склад'),[
    {row:2,cells:[],malformed:true}, {row:3,cells:['Маршрут','Склад']},
  ]);
});

test('CSV keeps quoted newlines and escaped quotes across decoder chunks',async () => {
  assert.deepEqual(await records('Тема;Описание\nМаршрут;"Терминал "','"А-7""\r','\nСклад"\nРейс;Приёмка'),[
    {row:2,cells:['Маршрут','Терминал "А-7"\r\nСклад']}, {row:4,cells:['Рейс','Приёмка']},
  ]);
});
