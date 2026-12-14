import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { actions } from '@taskcup/shared';
import { Language, type Locale } from '../../i18n';
import { useActionLabel } from './controls';

function Labels() {
  const label = useActionLabel();
  return <>{actions.map(action => <p key={action} data-action={action}>{label(action)}</p>)}</>;
}

it('names every catalog action in Russian and English instead of showing its key', () => {
  for (const locale of ['ru', 'en'] as Locale[]) {
    const html = renderToStaticMarkup(<Language value={locale}><Labels /></Language>);
    const raw = actions.filter(action => html.includes('data-action="' + action + '">' + action + '</p>'));
    expect(raw, locale).toEqual([]);
  }
});
