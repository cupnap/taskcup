import assert from 'node:assert/strict';
import {test} from 'node:test';
import {supportedLocales} from '@taskcup/shared';
import {chatCopy,providerLocale} from '../src/modules/chat/locale';
import {chatMessages} from '../src/modules/chat/messages';

test('every chat locale has complete copy, stable command names and Slack modal labels that fit', () => {
  const keys=Object.keys(chatMessages.en);
  const commands=(text:string)=>text.match(/\/taskcup [a-z]+/g)??[];
  assert.deepEqual(Object.keys(chatMessages).sort(),[...supportedLocales].sort());
  for (const language of supportedLocales) {
    const words=chatCopy(language);
    assert.ok(Array.from(words.teamsPreview).length <= 32, language + ' ' + words.teamsPreview);
    assert.deepEqual(Object.keys(words).sort(),[...keys].sort(),language);
    for (const [key,text] of Object.entries(words)) {
      assert.ok(text.trim(),language+' '+key);
      assert.deepEqual(commands(text),commands(chatMessages.en[key as keyof typeof words]),language+' '+key);
    }
    // https://docs.slack.dev/reference/views/modal-views/
    for (const label of [words.modalTitle,words.modalDone,words.submit,words.cancel]) {
      assert.ok(Array.from(label).length<=24,language+' '+label);
    }
    for (const label of [words.tabTitle,words.tabIntro,words.tabBrief,words.tabSettings,words.tabOpen,words.tabPrivacy]) {
      assert.doesNotMatch(label,/[<>&]/u,language+' '+label);
    }
  }
});

test('matches signed provider locales with regional aliases and unsupported languages', () => {
  for (const [tag,language] of [
    ['DE-de','de'],['fa-IR','fa'],['id-ID','id'],['en-AU','en'],['en-US','en'],['pt-AO','pt-BR'],
    ['pt-Latn-AO','pt-BR'],['en-Latn-AU','en'],['pt','pt-BR'],
    ['zh-Hant-HK','zh-CN'],['zh-Hans-SG','zh-CN'],['fa-AF','fa'],['prs','fa'],['in','id'],
    ['pt_Br',undefined],['sw',undefined],['*',undefined],[undefined,undefined],
  ] as const) {
    assert.equal(providerLocale(tag),language,tag);
  }
});
