// The messages are synthetic fixtures for the linked client behaviors and RFC formats.
const gmail = 'https://support.google.com/mail/answer/9259856?hl=en';
const outlook = 'https://support.microsoft.com/en-us/outlook/change-how-the-original-message-appears-in-replies-and-forwards';
const thunderbirdSignature = 'https://support.mozilla.org/en-US/kb/signatures';
const apple = 'https://support.apple.com/guide/iphone/reply-to-and-forward-emails-iph3caef30a/ios';
const yandex = 'https://www.yandex.ru/support/yandex-360/business/mail/ru/web/letter/read';
const yandexSignature = 'https://www.yandex.ru/support/yandex-360/business/mail/ru/web/preferences/about-sender/signature';
const mime = 'https://www.rfc-editor.org/rfc/rfc2046#section-5.1';
const rfc2047 = 'https://www.rfc-editor.org/rfc/rfc2047#section-8';
const rfc3676 = 'https://www.rfc-editor.org/rfc/rfc3676#section-4.5';
const rfc1489 = 'https://www.rfc-editor.org/rfc/rfc1489';

const envelope = [
  'From: Dispatch Desk <dispatch@example.test>',
  'To: issues@example.test',
  'Date: Wed, 11 Mar 2026 09:12:00 +0000',
  'MIME-Version: 1.0',
  'Message-ID: <march-2026@example.test>',
  'In-Reply-To: <notice@example.test>',
  'References: <root@example.test> <notice@example.test>',
];
const plain = 'Content-Type: text/plain; charset=utf-8';
const html = 'Content-Type: text/html; charset=utf-8';
export const eml = (content: string[], body: string, subject = 'Re: Update March manifests') =>
  Buffer.from([...envelope, 'Subject: ' + subject, ...content, '', body].join('\r\n').replace(/(?<!\r)\n/g, '\r\n'));
const mixed = (subtype: string, parts: [string[], string][], subject?: string) =>
  eml(['Content-Type: multipart/' + subtype + '; boundary="unique-boundary"'],
    parts.map(([headers, content]) => ['--unique-boundary', ...headers, '', content].join('\n'))
      .concat('--unique-boundary--').join('\n'), subject);

export const replies = [
  {name: 'Gmail EN plain top post', url: gmail, expected: 'The manifest is ready.', raw: eml([plain],
    'The manifest is ready.\n\nOn Wed, Mar 11, 2026 at 8:21 AM Operations <ops@example.test> wrote:\n> The March manifest failed validation.\n> Please retry.')},
  {name: 'Gmail RU wrapped attribution', url: gmail, expected: 'Проверила новую выгрузку.', raw: eml([plain],
    'Проверила новую выгрузку.\n\nср, 11 мар. 2026 г. в 08:21, Дежурный координатор из команды\nэксплуатации поставок <ops@example.test> написал:\n> Старая выгрузка возвращала ошибку.')},
  {name: 'Gmail EN HTML-only quote container', url: gmail, expected: 'Confirmed delivery at 09:12.', raw: eml([html],
    '<div dir="ltr">Confirmed delivery at 09:12.</div><div class="gmail_quote gmail_quote_container"><div class="gmail_attr">On Wed, Mar 11, 2026 at 8:21 AM Operations wrote:</div><blockquote class="gmail_quote">Previous content</blockquote></div>')},
  {name: 'Gmail multipart alternative', url: gmail + ' ' + mime, expected: 'Заказ отправлен.', raw: mixed('alternative', [
    [[plain], 'Заказ отправлен.\n\nOn Wed, 11 Mar 2026 Operations wrote:\n> Previous status.'],
    [[html], '<div>Заказ отправлен.</div><div class="gmail_quote">Previous status.</div>'],
  ])},
  {name: 'Outlook EN original message separator', url: outlook, expected: 'Please include the warehouse code.', raw: eml([plain],
    'Please include the warehouse code.\n\n-----Original Message-----\nFrom: Operations <ops@example.test>\nSent: Wed, March 11, 2026 8:21 AM\nTo: Dispatch Desk\nSubject: March manifest\n\nPrevious status.')},
  {name: 'Outlook RU forwarded header block', url: outlook, expected: 'Пожалуйста, приложите акт.', raw: eml([plain],
    'Пожалуйста, приложите акт.\n\nОт: Отдел снабжения <ops@example.test>\nОтправлено: 11 марта 2026 г. 08:21\nКому: Отдел логистики\nТема: Мартовский отчёт\n\nСтарый ответ.')},
  {name: 'Outlook HTML signature and divRplyFwdMsg with following siblings', url: outlook, expected: 'I can confirm the count.', raw: eml([html],
    '<div>I can confirm the count.</div><div id="ms-outlook-mobile-signature" dir="auto">Dispatch</div><hr><div id="divRplyFwdMsg"><b>From:</b> Operations<br><b>Sent:</b> Wed, March 11, 2026<br><b>To:</b> Dispatch<br><b>Subject:</b> Updates</div><div>Original content is a sibling.</div>')},
  {name: 'Outlook EN unmarked header block', url: outlook, expected: 'I approved the current manifest.', raw: eml([plain],
    'I approved the current manifest.\n\nFrom: Operations <ops@example.test>\nSent: Wed, March 11, 2026 8:21 AM\nTo: Dispatch Desk\nSubject: March manifest\n\nPrevious version.')},
  {name: 'Thunderbird EN signature and quoted prefix', url: thunderbirdSignature, expected: 'I’ve checked the total.', raw: eml([plain],
    'I’ve checked the total.\n\n-- \nDispatch Desk\nOperations\n\nOn 3/11/2026 8:21 AM, Operations wrote:\n> Missing total.')},
  {name: 'Thunderbird RU HTML attribution and signature', url: thunderbirdSignature, expected: 'Уточнила сроки.', raw: eml([html],
    '<p>Уточнила сроки.</p><pre class="moz-signature" cols="72">-- \nСнабжение</pre><div class="moz-cite-prefix">11.03.2026 08:21, Ops пишет:</div><blockquote type="cite">Исходное письмо</blockquote>')},
  {name: 'Thunderbird RFC 3676 flowed paragraph with signature', url: rfc3676, expected: 'The next order will ship from the warehouse tomorrow.', raw: eml(
    ['Content-Type: text/plain; charset=utf-8; format=flowed'],
    'The next order will ship from the warehouse \ntomorrow.\n\n> The previous order was returned.\n\n-- \nDispatch Desk')},
  {name: 'Apple Mail EN HTML cite block and iPhone signature', url: apple, expected: 'Please sign off by 16:00.', raw: eml([html],
    '<div>Please sign off by 16:00.</div><div>Sent from my iPhone</div><div><br><blockquote type="cite">On Mar 11, 2026, at 08:21, Operations wrote:<br>Earlier email</blockquote></div>')},
  {name: 'Apple Mail RU plain signature and quoted reply', url: apple, expected: 'Буду на складе к девяти.', raw: eml([plain],
    'Буду на складе к девяти.\n\nОтправлено с iPhone\n\n> 11 марта 2026 г., в 08:21, Эксплуатация написала:\n> Будут изменения.')},
  {name: 'Yandex RU plain reply line', url: yandex, expected: 'Обновила график на четверг.', raw: eml([plain],
    'Обновила график на четверг.\n\n11.03.2026, 08:21, «Отдел доставки» <ops@example.test>:\n> Прежний график был на среду.')},
  {name: 'Yandex RU HTML attribution before nested blockquote', url: yandex, expected: 'Можно принять товар.', raw: eml([html],
    '<div>Можно принять товар.</div><div>&nbsp;</div><div><br /></div><div>11.03.2026, 08:21, "Отдел доставки" &lt;ops@example.test&gt;:</div><blockquote><p>Цитата<br /></p><blockquote class="archivefwmi-quote">Самое раннее письмо</blockquote></blockquote>')},
  {name: 'Yandex RU HTML signature', url: yandexSignature, expected: 'Сдвинули совещание на час.', raw: eml([html],
    '<div>Сдвинули совещание на час.</div><div data-marker="__SIG_PRE__">С уважением,<br>Отдел логистики</div><blockquote>Прежнее время.</blockquote>')},
  {name: 'RFC 2047 EN subject split into folded encoded words', url: rfc2047, expected: 'Accepted.',
    subject: 'The next café shipment has a confirmed route.', raw: eml([plain], 'Accepted.\n\n> Older message.',
      '=?ISO-8859-1?B?VGhlIG5leHQgY2Fm6SBzaGlw?=\n =?ISO-8859-2?B?bWVudCBoYXMgYSBjb25maXJtZWQgcm91dGUu?=')},
  {name: 'RFC 1489 KOI8-R base64 body', url: rfc1489 + ' https://www.rfc-editor.org/rfc/rfc2045#section-6.8', expected: 'Код для обмена.',
    raw: eml(['Content-Type: text/plain; charset=koi8-r', 'Content-Transfer-Encoding: base64'],
      '68/EIMTM0SDPws3FzsEuDQoNCj4gT2xkIHN0YXR1cw0K')},
  {name: 'Windows-1251 QP body preserves Cyrillic and unfolds a soft break', url: 'https://www.rfc-editor.org/rfc/rfc2045#section-6.7',
    expected: 'Новый срок.', raw: eml(['Content-Type: text/plain; charset=windows-1251', 'Content-Transfer-Encoding: quoted-printable'],
      '=CD=EE=E2=FB=E9=20=\n=F1=F0=EE=EA.\n\n> Old date')},
  {name: 'RFC 2046 mixed MIME and RFC 2392 inline image', url: mime + ' https://www.rfc-editor.org/rfc/rfc2392#section-3',
    expected: 'See attached manifest.', attachments: [['manifest.csv', 'SKU,Qty\r\nA42,2\r\n'], ['chart.gif', 'GIF89a']],
    raw: mixed('mixed', [
      [[html], '<p>See attached manifest.</p><img src="cid:chart@example.test"><blockquote>Previous list</blockquote>'],
      [['Content-Type: text/csv', 'Content-Disposition: attachment; filename="manifest.csv"', 'Content-Transfer-Encoding: base64'],
        'U0tVLFF0eQ0KQTQyLDINCg=='],
      [['Content-Type: image/gif', 'Content-Disposition: inline; filename="chart.gif"', 'Content-ID: <chart@example.test>',
        'Content-Transfer-Encoding: base64'], 'R0lGODlh'],
    ])},
];
