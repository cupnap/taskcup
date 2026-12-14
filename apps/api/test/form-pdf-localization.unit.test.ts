import assert from 'node:assert/strict';
import {buffer} from 'node:stream/consumers';
import test from 'node:test';
import {formSurfaceText, type AppLocale, type IssueForm} from '@taskcup/shared';
import {writeFormPdf} from '../src/modules/forms/response-documents';
import {inspectPdf} from './pdf-inspect';

const date = '2026-01-01T00:00:00.000Z';
const form: IssueForm = {
  id: '00000000-0000-4000-8000-000000000001', templateId: '00000000-0000-4000-8000-000000000002',
  name: 'Release checklist', description: '', status: 'submitted', version: 1,
  fields: [], answers: {}, submitterEmail: null, lockOnSubmit: false, createdAt: date, updatedAt: date,
};

for (const locale of ['fa', 'ja', 'zh-CN', 'id'] satisfies AppLocale[]) {
  test('the PDF embeds localized form labels in ' + locale, async () => {
    const localizedForm = locale === 'fa' ? {...form, name: 'پژوهش، چک و گل (پ چ ژ گ)'} : form;
    const pages = await inspectPdf(await buffer(writeFormPdf('DEMO-1', localizedForm, locale)));
    const text = pages.flatMap(page => page.text.map(item => item.value)).join('\n');
    const copy = formSurfaceText(locale);
    assert.ok(text.includes(copy.status), JSON.stringify(text));
    assert.ok(text.includes(copy.responseSubmitted.replaceAll('\u200c', ' ')), JSON.stringify(text));
    assert.ok(text.includes(localizedForm.name), JSON.stringify(text));
    if (locale === 'fa') {
      const glyphs = pages.flatMap(page => page.glyphs);
      for (const letter of 'پچژگ') {
        const forms = new Set(glyphs.filter(glyph => glyph.unicode === letter).map(glyph => glyph.fontChar));
        assert.ok(forms.size >= 2, 'Expected isolated and joined glyphs for ' + letter);
      }
    }
  });
}
