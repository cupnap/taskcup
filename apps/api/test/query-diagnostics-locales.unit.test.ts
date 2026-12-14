import assert from 'node:assert/strict';
import {test} from 'node:test';
import {supportedLocales, tqlMessage, tqlReasons} from '@taskcup/shared';

test('every supported locale renders all TQL diagnostics with the source arguments', () => {
  for (const locale of supportedLocales) {
    for (const reason of tqlReasons) {
      const marker = 'chosen-field';
      const canonical = tqlMessage(reason, 'en', marker);
      const translated = tqlMessage(reason, locale, marker);
      assert.equal(translated.includes(marker), canonical.includes(marker), locale + ' ' + reason);
      if (!['ru', 'en'].includes(locale))
        assert.notEqual(translated, canonical, locale + ' ' + reason);
    }
  }
});
