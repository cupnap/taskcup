import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { webhookEventSchema } from '@taskcup/shared';
import { Language, useText, type Locale } from '../../i18n';

function Missing() {
  const {lookup} = useText();
  return <>{webhookEventSchema.options.filter(event => !lookup('webhooks.event.' + event)).join(',')}</>;
}

it('names every public webhook event in Russian and English', () => {
  for (const locale of ['ru', 'en'] as Locale[])
    expect(renderToStaticMarkup(<Language value={locale}><Missing /></Language>), locale).toBe('');
});
