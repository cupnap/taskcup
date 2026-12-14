import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);

function symbolicCopyModes(source) {
  return source.replace(/\\\r?\n/g, ' ').split('\n')
    .filter(line => /^\s*(?:COPY|ADD)\s(?:.*\s)?--chmod=(?!0?[0-7]{3,4}\s)/i.test(line))
    .map(line => line.trim());
}

test('finds symbolic modes that older BuildKit releases apply without directory access', () => {
  assert.deepEqual(symbolicCopyModes('COPY --from=build --chmod=u=rwX,go=rX /out ./out'), [
    'COPY --from=build --chmod=u=rwX,go=rX /out ./out',
  ]);
  assert.equal(symbolicCopyModes('COPY \\\n  --chmod=go=rX file ./').length, 1);
  assert.deepEqual(symbolicCopyModes('COPY --chmod=0644 file ./\nCOPY --chmod=755 file ./\nRUN chmod -R go=rX /out'), []);
});

test('Dockerfiles copy with numeric modes only', async () => {
  const files = ['Dockerfile'];
  for (const folder of ['docker', 'packaging']) {
    for (const file of await readdir(new URL(`${folder}/`, root), {recursive: true})) {
      if (/(?:^|\/)(?:Dockerfile(?:\.[\w-]+)?|[\w.-]+\.Dockerfile)$/.test(file)) files.push(`${folder}/${file}`);
    }
  }
  assert.ok(files.includes('docker/production/Dockerfile'));
  for (const file of files) {
    assert.deepEqual(symbolicCopyModes(await readFile(new URL(file, root), 'utf8')), [], file);
  }
});
