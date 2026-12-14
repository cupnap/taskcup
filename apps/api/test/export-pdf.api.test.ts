import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import {issueFixture, response} from './issues-fixture';
import {inspectPdf} from './pdf-inspect';

async function pdf(res: Response) {
  assert.equal(res.status, 200, res.status === 200 ? undefined : await res.text());
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="[^"]+[.]pdf"$/u);
  return inspectPdf(Buffer.from(await res.arrayBuffer()));
}

const textOn = (pages: Awaited<ReturnType<typeof inspectPdf>>) => pages.flatMap(page => page.text.map(item => item.value)).join(' ');

test('issue card and search PDFs retain searchable Cyrillic, wrapped details and repeated table headers', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {language: 'ru'}), 200);
  const title = 'Проверка накладной перед выездом';
  const first = 'Первый абзац содержит маршрут поставки.';
  const last = 'Последняя строка содержит номер пломбы.';
  const body = [first, ...Array.from({length: 75}, () => 'Сверить накладную с ведомостью и проверить температуру груза.'), last].join('\n');
  await response(await f.request(f.admin, f.list, 'POST', {title, description: body}), 201);
  for (let item = 2; item <= 37; item++) {
    await response(await f.request(f.admin, f.list, 'POST', {
      title: 'Накладная № ' + item + ' на доставку крупной партии грузов на центральный распределительный терминал',
    }), 201);
  }
  const card = await pdf(await f.request(f.viewer, '/export/issues/SHIP-1?format=pdf'));
  assert.ok(card.length > 1, 'a long detail field continues on the next page');
  assert.ok(textOn(card).includes(title));
  assert.ok(textOn(card).includes(first));
  assert.ok(textOn(card).includes(last), 'a long field is preserved through its final line');
  assert.ok(card.every(page => !page.rasterized));

  const list = await pdf(await f.request(f.viewer, '/query/export?' + new URLSearchParams({
    format: 'pdf', q: 'project = SHIP ORDER BY key ASC', columns: 'key,title',
  })));
  assert.ok(list.length > 1);
  for (const page of list) {
    assert.ok(page.text.some(item => item.value === 'Тема'), 'every list page repeats its column headers');
    assert.equal(page.rasterized, false);
  }
  assert.match(textOn(list), /SHIP-37/u);
  const details = await pdf(await f.request(f.viewer, '/query/export?' + new URLSearchParams({
    format: 'pdf-details', q: 'key = SHIP-1',
  })));
  assert.ok(textOn(details).includes(first));
  assert.ok(textOn(details).includes(last));
  const denied = await response(await f.request(f.outsider, '/export/issues/SHIP-1?format=pdf'), 404);
  assert.deepEqual(denied, await response(await f.request(f.outsider, '/export/issues/SHIP-9999?format=pdf'), 404));
});

test('a multipage report PDF preserves searchable Cyrillic and repeats its table headers', async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {language: 'ru'}), 200);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1 LIMIT 1', [f.main.id]);
  const date = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  const pages = await pdf(await f.request(f.viewer,
    '/boards/' + board!.id + '/reports/export?kind=flow&format=pdf&from=' + date(-45) + '&to=' + date(1)));
  assert.ok(pages.length > 1);
  assert.match(textOn(pages), /Накопительный поток/u);
  for (const page of pages) {
    assert.ok(page.text.some(item => item.value === 'Дата'));
    assert.equal(page.rasterized, false, 'charts and report text are drawn as PDF vectors and text');
  }
});

test('three-column dashboard PDF and PNG keep widget coordinates and leave the empty column in place', async t => {
  const f = await issueFixture(t);
  const port = await f.project('PORT4BC6DB');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [port.id, f.viewer.id]);
  for (const title of ['Левый терминал', 'Правый терминал', 'Вторая сводка']) {
    await response(await f.request(f.admin, '/projects/' + port.id + '/issues', 'POST', {title}), 201);
  }
  const widget = (column: number, number: number) => ({
    id: randomUUID(), kind: 'results', column, fields: ['key', 'title'], source: {kind: 'tql', q: 'key = ' + port.key + '-' + number},
  });
  const {id} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Сводка по терминалам', columns: 3, widgets: [widget(2, 2), widget(0, 1), widget(0, 3)],
    share: {kind: 'project', id: f.main.id},
  }), 201);
  const url = '/dashboards/' + id + '/export?format=';
  const res = await f.request(f.viewer, url + 'png');
  assert.equal(res.status, 200);
  const {data, info} = await sharp(Buffer.from(await res.arrayBuffer())).removeAlpha().raw().toBuffer({resolveWithObject: true});
  const header = (x: number, y: number) => {
    const offset = (y * info.width + x) * info.channels;
    return data[offset] === 232 && data[offset + 1] === 238 && data[offset + 2] === 246;
  };
  const columns = [0.16, 0.5, 0.82].map(part => Math.floor(part * info.width));
  const headerRows = Array.from({length: info.height}, (_, y) => y).filter(y => header(columns[0]!, y));
  assert.ok(headerRows.some(y => header(columns[2]!, y) && !header(columns[1]!, y)), 'PNG puts the two top headers beside each other with an empty center');

  const [page] = await pdf(await f.request(f.viewer, url + 'pdf'));
  assert.ok(page && !page.rasterized);
  const rows = [1, 2, 3].map(number => page.text.find(item => item.value.trim() === port.key + '-' + number));
  const [left, right, lower] = rows;
  assert.ok(left && right && lower, 'the complete issue keys stay searchable in narrow table cells');
  assert.ok(left.x < 0.1 && right.x > 0.67 && right.x < 0.73, 'PDF keeps the left and right thirds');
  assert.ok(Math.abs(left.y - right.y) < 0.005, 'the top widgets share a baseline');
  assert.ok(Math.abs(left.x - lower.x) < 0.005 && lower.y > left.y + 0.06, 'the second left widget stacks below the first');
});
