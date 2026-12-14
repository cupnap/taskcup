import assert from 'node:assert/strict';
import {test} from 'node:test';
import {importJobSchema} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {excel, upload, status} from './import-job-upload-fixture';

test('A 95 MiB UTF-8 CSV validates all physical rows through the default import limit',{timeout:240_000},async t => {
  const f = await issueFixture(t);
  const route = `/projects/${f.main.id}/imports/jobs`;
  const lines = ['Тема;Описание;Код;Срок\r\n'];
  let bytes = Buffer.byteLength(lines[0]!);
  let count = 0;
  while (bytes < 95*1024*1024) {
    const line = `"Сверить накладную № ${4875+count}";"Получатель: Петров. Маршрут ${count%293}, окно ${count%8+9}:00. Склад ждёт подтверждения от экспедитора.";п-${count};\r\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line);
    count++;
  }
  const job = importJobSchema.parse(await response(await upload(f,f.member,route,
    {format:'csv',mode:'preview',mapping:excel},lines.join('')),202));
  const ready = await status(f,f.member,route+'/'+job.id,['ready'],180_000);
  assert.deepEqual([ready.total,ready.report?.valid,ready.report?.problemCount],[count,count,0]);
});
