import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ApiError} from '../src/core';
import {previewAllowance, previewEntriesFor, previewHostEntry} from '../src/modules/links/preview-destinations';
import {previewUrl} from '../src/modules/links/preview-target';

const allow = (entries: string[], url: string) => previewAllowance(entries, new URL(url));
const refused = (entries: string[], url: string) => assert.throws(() => allow(entries, url),
  (error: unknown) => error instanceof ApiError && error.getStatus() === 400, entries.join(',') + ' ' + url);

test('previews reach ports 80 and 443, and another port only on a host the administrator listed with it', () => {
  assert.deepEqual(allow([], 'https://wiki.example.org/page'), []);
  assert.deepEqual(allow([], 'http://wiki.example.org:80/page'), []);
  refused([], 'https://wiki.example.org:8443/page');
  refused(['wiki.corp.example'], 'http://wiki.corp.example:8090/');
  refused(['10.20.0.0/16'], 'http://10.20.3.4:8080/');
  assert.deepEqual(allow(['wiki.corp.example', '10.20.0.0/16'], 'http://wiki.corp.example/'), ['wiki.corp.example', '10.20.0.0/16']);
  assert.deepEqual(allow(['wiki.corp.example:8090', '10.20.0.0/16'], 'http://wiki.corp.example:8090/'), ['wiki.corp.example']);
  refused(['wiki.corp.example:8090'], 'http://jira.corp.example:8090/');
  assert.deepEqual(allow(['[fd00::5]:8443'], 'https://[fd00:0::5]:8443/'), ['fd00::5']);
  assert.deepEqual(allow(['WIKI.Corp.Example.:8090'], 'http://wiki.corp.example:8090/'), ['wiki.corp.example']);
});

test('preview list entries reject ports out of range and malformed hosts', () => {
  for (const entry of ['wiki.corp:0', 'wiki.corp:65536', 'wiki corp', '10.0.0.0/33', 'wiki.corp:80:80', '[fd00::5]:', 'fd00::5:8080x']) {
    assert.throws(() => previewHostEntry(entry), entry);
  }
  assert.deepEqual(previewHostEntry('10.0.0.5:8080'), {host: '10.0.0.5', port: 8080});
  assert.deepEqual(previewHostEntry('10.0.0.0/8'), {host: '10.0.0.0/8', port: undefined});
  assert.deepEqual(previewHostEntry('[FD00:0::5]'), {host: 'fd00::5', port: undefined});
});

test('only the entries that admitted an internal hop are remembered with its preview', () => {
  const entries = ['wiki.corp.example', '10.20.0.0/16', 'jira.corp.example:8080', '10.20.0.7:8080'];
  assert.deepEqual(previewEntriesFor(entries, new URL('http://wiki.corp.example/'), '10.20.0.7', true), ['wiki.corp.example', '10.20.0.0/16']);
  assert.deepEqual(previewEntriesFor(entries, new URL('http://jira.corp.example:8080/'), '10.20.0.7', true), ['jira.corp.example:8080', '10.20.0.7:8080']);
  assert.deepEqual(previewEntriesFor(entries, new URL('http://docs.corp.example/'), '10.30.0.1', true), []);
  assert.deepEqual(previewEntriesFor(entries, new URL('http://wiki.corp.example/'), '93.184.216.34', false), []);
  assert.deepEqual(previewEntriesFor(entries, new URL('http://jira.corp.example:8080/'), '93.184.216.34', false), ['jira.corp.example:8080']);
});

test('one-letter t and p query parameters never reach the anonymous request', () => {
  assert.equal(previewUrl('https://example.org/share?t=magic-link-77&p=hunter2&id=9&v=abc').search, '?id=9&v=abc');
  assert.equal(previewUrl('https://wiki.example.org/x?page_id=12&ELEMENT_ID=4&sessid=s&code=c').search, '?ELEMENT_ID=4&page_id=12');
});
