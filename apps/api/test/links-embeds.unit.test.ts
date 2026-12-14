import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as shared from '@taskcup/shared';

const expected = [
  ['https://www.figma.com/design/FixtureDesign0001/Example-design-file?node-id=0-3&token=private#test',
    'figma', 'https://embed.figma.com/design/FixtureDesign0001?embed-host=taskcup&node-id=0-3'],
  ['https://www.loom.com/share/00000000000040008000000000000002?sid=tracking&t=25',
    'loom', 'https://www.loom.com/embed/00000000000040008000000000000002?t=25'],
  ['https://miro.com/app/board/oFixture000=/?origin=tracking', 'miro', 'https://miro.com/app/live-embed/oFixture000=/'],
  ['https://lucidchart.com/documents/embeddedchart/00000000-0000-4000-8000-000000000003',
    'lucid', 'https://lucidchart.com/documents/embeddedchart/00000000-0000-4000-8000-000000000003'],
  ['https://viewer.diagrams.net/?highlight=0000ff#RZXhhbXBsZS1kaWFncmFt', 'drawio', 'https://viewer.diagrams.net/#RZXhhbXBsZS1kaWFncmFt'],
  ['https://docs.google.com/spreadsheets/d/1FixtureSpreadsheet00000000000000A/edit#gid=17',
    'google', 'https://docs.google.com/spreadsheets/d/1FixtureSpreadsheet00000000000000A/preview?gid=17'],
] as const;

test('provider embeds follow fixed HTTPS routes and preserve only documented view parameters', () => {
  assert.equal(typeof shared.externalEmbed, 'function');
  for (const [url, provider, embed] of expected) {
    assert.deepEqual(shared.externalEmbed(url), {provider, url: embed});
    assert.ok(shared.externalEmbedFrameSources.some(source => embed.startsWith(source)));
  }
});

test('provider embed treats unsupported paths and untrusted origins as normal links', () => {
  for (const url of ['https://www.figma.com.example.test/design/FixtureDesign0001',
    'https://evil@www.figma.com/design/FixtureDesign0001', 'http://www.loom.com/share/00000000000040008000000000000002',
    'https://docs.google.com:8443/document/d/1FixtureSpreadsheet00000000000000A/edit',
    'https://viewer.diagrams.net/#Uhttps%3A%2F%2Fattacker.example%2Ftracking',
    'https://docs.google.com/recaptcha/api2/anchor', 'https://lucid.app/embeds?token=unused',
    'https://my-wiki.example.test/pages/viewpage.action?pageId=42'])
    assert.equal(shared.externalEmbed(url), null);
});
