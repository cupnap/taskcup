import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it} from 'vitest';
import {Language} from '../../i18n';
import {StudioForm} from './StudioForm';

const task = {busy: false, error: undefined, run: async () => undefined} as never;
const initial = {id: 'a', projectId: 'p', accountId: 'u', name: 'Склад', description: '', instructions: 'Сверь.', enabled: true, version: 1,
  execution: 'builtIn', secrets: [{name: 'depot', configured: true}],
  contextAction: {url: 'https://warehouse.example.test/status', bearerSecret: 'depot', fields: [{name: 'status', path: '$.deliveries[*].status'}]}} as const;

describe('agent data source', () => {
  it('lists the declared response fields with their JSONPath', () => {
    const html = renderToStaticMarkup(<Language value="ru"><StudioForm initial={initial as never} path="/x" task={task} dismiss={() => undefined} saved={() => undefined}/></Language>);
    expect(html).toContain('Поля ответа для модели');
    expect(html).toContain('value="$.deliveries[*].status"');
  });
});
