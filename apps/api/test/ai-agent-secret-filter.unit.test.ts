import assert from 'node:assert/strict';
import test from 'node:test';
import {AgentSecretFilter, legacyNamedSecrets, replaceNamedSecrets, type NamedSecrets} from '../src/modules/ai-agents/named-secrets';

const token = 'qa+depot/auth?token=2081';
const document = 'ключ накладной "пример" \\путь';
const longKey = 'sk-live-' + 'A1b2C3d4E5f6G7h8'.repeat(5);
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const hex = (text: string) => Buffer.from(text, 'utf8').toString('hex');
const php = (text: string) => JSON.stringify(text).replace(/\//g, '\\/');
const asciiJson = (text: string) => JSON.stringify(text).replace(/[^\x00-\x7f]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
const dump = (text: string, line: (offset: string, bytes: string, text: string) => string) => Array.from(
  {length: Math.ceil(text.length / 16)}, (_, index) => text.slice(index * 16, index * 16 + 16))
  .map((part, index) => line((index * 16).toString(16), hex(part).match(/../g)!.join(' '), part)).join('\n');
const empty = (): NamedSecrets => ({current: {}, retired: []});
const named = (values: Record<string, string>) => replaceNamedSecrets(empty(), Object.entries(values).map(([name, value]) => ({name, value})));

// An action response or an answer carries the value in a simple encoding.
const encoded: [string, string, string][] = [
  ['base64 of "Bearer " and the token', token, base64('Bearer ' + token)],
  ['base64 of "svc:" and the token', token, base64('svc:' + token)],
  ['base64 of "Token: " and the token', token, base64('Token: ' + token)],
  ['base64 of a JSON object', token, base64(JSON.stringify({auth: token}))],
  ['base64 shifted by one byte', token, base64('a' + token)],
  ['base64 shifted by two bytes', token, base64('ab' + token)],
  ['base64 cut in the middle of a quantum', token, base64('Basic svc:' + token).slice(3)],
  ['base64url of a prefixed value', token, Buffer.from('user:' + token).toString('base64url')],
  ['MIME base64 of a long key', longKey, base64('key=' + longKey).replace(/.{76}/g, '$&\r\n')],
  ['JSON with an escaped slash', token, php(token)],
  ['JSON \\u escape', token, token.replace('q', '\\u0071')],
  ['ASCII-only JSON of a Cyrillic value', document, asciiJson(document)],
  ['BOM and an escaped slash', token, '﻿{"echo":' + php(token) + '}'],
  ['NDJSON with escaped values', token, '{"echo":' + php(token) + '}\n{"ok":true}\n'],
  ['spaced hex', token, hex(token).match(/../g)!.join(' ')],
  ['upper-case hex with colons', token, hex(token).toUpperCase().match(/../g)!.join(':')],
  ['\\x escapes', token, hex(token).match(/../g)!.map(byte => '\\x' + byte).join('')],
  ['0x bytes', token, hex(token).match(/../g)!.map(byte => '0x' + byte).join(', ')],
  ['hex at an odd offset', token, 'f' + hex(token)],
  ['double URL encoding', token, encodeURIComponent(encodeURIComponent(token))],
  ['form encoding', document, new URLSearchParams([['v', document]]).toString()],
  ['HTML entities', token, token.replace('/', '&#x2F;').replace('?', '&#63;')],
  ['decomposed Unicode', 'йод-ключ-77', 'йод-ключ-77'.normalize('NFD')],
  ['base64 of spaced hex', token, base64(hex(token).match(/../g)!.join(' '))],
  // Line-wrapped hex, as xxd, od and hexdump print it.
  ['xxd -p', longKey, hex('Bearer ' + longKey).replace(/.{60}/g, '$&\n')],
  ['xxd -p with CRLF and indentation', longKey, hex('Bearer ' + longKey).replace(/.{60}/g, '$&\r\n    ')],
  ['xxd', token, dump(token, (offset, bytes, text) => offset.padStart(8, '0') + ': ' + bytes.replace(/(..) (..)/g, '$1$2') + '  ' + text)],
  ['od -An -tx1', token, dump(token, (_, bytes) => ' ' + bytes)],
  ['od -tx1', token, dump(token, (offset, bytes) => parseInt(offset, 16).toString(8).padStart(7, '0') + ' ' + bytes)],
  ['hexdump -C', token, dump(token, (offset, bytes, text) => offset.padStart(8, '0') + '  ' + bytes.slice(0, 23) + '  ' + bytes.slice(24) + '  |' + text + '|')],
  ['base64 wrapped with indentation', longKey, base64('key=' + longKey).replace(/.{64}/g, '$&\n      ')],
  ['base64 of UTF-16LE', token, Buffer.from('Bearer ' + token, 'utf16le').toString('base64')],
];

test('encodings of a secret are detected and never survive redaction', async () => {
  for (const [name, value, form] of encoded) {
    const filter = new AgentSecretFilter(named({depot: value}));
    const text = 'Ответ источника: ' + form + ' — конец.';
    assert.equal(await filter.contains(text), true, name);
    const redacted = await filter.redact(text);
    assert.equal(await filter.contains(redacted), false, name + ' after redaction');
    assert.ok(!redacted.includes(form), name + ' kept the encoded form');
    const data = await filter.modelData({result: text, list: [form], [form]: 1}) as Record<string, unknown>;
    assert.equal(await filter.contains(JSON.stringify(data)), false, name + ' in model data');
  }
});

test('The exact value is replaced in place and the rest of the text stays readable', async () => {
  const filter = new AgentSecretFilter(named({depot: token, document}));
  assert.equal(await filter.redact('Ключ ' + token + ' и ' + document + '.'), 'Ключ … и ….');
  assert.equal(await filter.redact('Сверка без секретов: рампа 7, 2026 год.'), 'Сверка без секретов: рампа 7, 2026 год.');
  assert.equal(await filter.instructions('Источник ' + token + ', документ ' + document + '.'),
    'Источник {{secret.depot}}, документ {{secret.document}}.');
});

test('A value that is part of the reference syntax still gets a regular reference', async () => {
  for (const value of ['secret', 'ret', 'sec', 'legacy']) {
    const secrets = legacyNamedSecrets([value]);
    assert.deepEqual(Object.keys(secrets.current), ['legacy-1'], value);
    const filter = new AgentSecretFilter(secrets);
    const instructions = await filter.instructions('Ключ интеграции: ' + value + '. Не раскрывай.');
    assert.equal(instructions, 'Ключ интеграции: {{secret.legacy-1}}. Не раскрывай.', value);
    assert.equal(await filter.contains(instructions), false, value);
    assert.equal(await filter.redact(instructions), instructions, value);
  }
});

const rotation = (round: number) => Array.from({length: 20}, (_, index) => ({
  name: 's' + index, value: ('r' + round + 'v' + index + '-').padEnd(500, String.fromCharCode(97 + (round + index) % 26) + 'Ж9'),
}));

test('Two hundred rotations of twenty 500-character secrets keep storage and checks bounded', async () => {
  const day = 86_400_000;
  const start = Date.UTC(2026, 0, 1);
  let secrets = empty();
  for (let round = 0; round < 200; round++) {
    secrets = replaceNamedSecrets(secrets, rotation(round), start + round * 60_000);
    assert.ok(JSON.stringify(secrets).length < 40_000, 'stored secrets grew to ' + JSON.stringify(secrets).length + ' characters at rotation ' + round);
  }
  const stored = JSON.stringify(secrets);
  assert.ok(!stored.includes(rotation(198)[0]!.value), 'a retired value is stored in plain text');
  const filter = new AgentSecretFilter(secrets);
  const text = 'Проверьте поставку и сверку накладных. '.repeat(300).slice(0, 12_000);
  assert.equal(await filter.contains(text), false);
  assert.equal(await filter.contains('старый ключ ' + rotation(198)[3]!.value), true, 'a recent retired value is not detected');
  assert.equal(await filter.redact('старый ключ ' + rotation(195)[3]!.value + '.'), 'старый ключ ….');
  assert.equal(await filter.contains('старый ключ ' + rotation(150)[3]!.value), false, 'an old revision is kept beyond the limit');
  const later = replaceNamedSecrets(secrets, rotation(200), start + 200 * 60_000 + 91 * day);
  assert.equal(await new AgentSecretFilter(later).contains(rotation(198)[3]!.value), false, 'an expired revision is kept');
  assert.equal(await new AgentSecretFilter(later).contains(rotation(199)[3]!.value), true, 'the values retired now are lost');
});

test('A value that returns to use is no longer kept as retired', async () => {
  const first = named({depot: token});
  const rotated = replaceNamedSecrets(first, [{name: 'depot', value: 'qa-rotated-token-9528'}]);
  const restored = replaceNamedSecrets(rotated, [{name: 'depot', value: token}]);
  const filter = new AgentSecretFilter(restored);
  assert.equal(await filter.instructions('Ключ ' + token), 'Ключ {{secret.depot}}');
  assert.equal(await filter.instructions('Прежний ключ qa-rotated-token-9528'), 'Прежний ключ …');
});
