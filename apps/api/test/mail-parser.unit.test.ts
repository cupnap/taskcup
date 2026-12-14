import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseIncomingMail } from '../src/modules/mail/incoming/parser';
import { eml, replies } from './fixtures/mail/replies';

for (const {name, url, raw, expected, subject, attachments} of replies) {
  test(name + ' — ' + url, async () => {
    const parsed = await parseIncomingMail(raw);
    assert.equal(parsed.text, expected);
    assert.equal(parsed.from, 'dispatch@example.test');
    assert.equal(parsed.messageId, '<march-2026@example.test>');
    assert.deepEqual(parsed.references, ['<notice@example.test>', '<root@example.test>']);
    if (subject) assert.equal(parsed.subject, subject);
    if (attachments) assert.deepEqual(parsed.attachments.map(item => [item.name, item.content.toString()]), attachments);
  });
}

test('HTML-only comments contain safe text without remote images, executable markup or mention syntax', async () => {
  const parsed = await parseIncomingMail(eml(['Content-Type: text/html; charset=UTF-8'],
    '<div>Confirmation&nbsp;&amp; review.</div><script>private()</script><style>p{background:url(https://pixel.example)}</style>' +
    '<img src="https://pixel.example/1.png"><div><a href="javascript:void(0)">Review</a></div>' +
    '<div>@[d7b82f74-39ce-4f0b-8f10-cc609c318a03]</div>'));
  assert.equal(parsed.text, 'Confirmation & review.\nReview\n@[d7b82f74-39ce-4f0b-8f10-cc609c318a03]');
  assert.ok(!parsed.body.includes('@[d7b82f74-39ce-4f0b-8f10-cc609c318a03]'));
});

test('RFC 5322 duplicate From headers cannot establish sender identity', async () => {
  const parsed = await parseIncomingMail(Buffer.from(
    'From: attacker@example.test\r\nFrom: member@example.test\r\nSubject: duplicate\r\n\r\nhello',
  ));
  assert.equal(parsed.from, null);
});

test('RFC 3464 multipart/report is recognized as a delivery status notification — https://www.rfc-editor.org/rfc/rfc3464#section-6', async () => {
  const dsn = eml(['Content-Type: multipart/report; report-type=delivery-status; boundary="report"'], [
    '--report', 'Content-Type: text/plain; charset=utf-8', '', 'The recipient mailbox was unavailable.',
    '--report', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; sender.example.test', '',
    'Final-Recipient: rfc822; issues@example.test', 'Action: failed', 'Status: 5.2.0',
    '--report--', '',
  ].join('\n'));
  assert.equal((await parseIncomingMail(dsn)).automatic, true);
});

test('MIME body exceeds decoded text limit or lacks a message header block', async () => {
  await assert.rejects(parseIncomingMail(eml(['Content-Type: text/plain'], 'x'.repeat(2 * 1024 * 1024 + 1))),
    {code: 'MAIL_TOO_LARGE'});
  await assert.rejects(parseIncomingMail(Buffer.from('Unterminated email header')), {code: 'MAIL_MALFORMED'});
});
