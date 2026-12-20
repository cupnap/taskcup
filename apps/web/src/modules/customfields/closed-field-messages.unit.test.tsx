import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { RequestError } from '../../client';
import { Notice } from '../../ui/components';
import { codeOf, useResource } from '../../ui/hooks';
import { ProjectArchiveExport } from '../site-export/ProjectArchiveExport';

vi.mock('../../ui/hooks', async (load) => ({
  ...await load<typeof import('../../ui/hooks')>(), useResource: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const refusal = (details?: unknown) => renderToStaticMarkup(
  <Notice error={codeOf(new RequestError('WORKFLOW_FIELD_CLOSED', 409, details))} />);

it('names the fields that stop a transition to an administrator only', () => {
  expect(refusal({closedFields: ['Номер пломбы', 'Рампа']})).toContain('Номер пломбы, Рампа');
  expect(refusal()).toContain('Обратитесь к администратору проекта');
  expect(refusal({statusId: 'done'})).toContain('Обратитесь к администратору проекта');
  expect(codeOf(new RequestError('NOT_FOUND', 404, {closedFields: ['Рампа']}))).toBe('NOT_FOUND');
});

it('warns about hidden fields before somebody takes an archive', () => {
  const shown = (closedFields?: string[]) => {
    vi.mocked(useResource).mockReturnValue({data: {closedFields}} as ReturnType<typeof useResource>);
    return renderToStaticMarkup(<ProjectArchiveExport path="/projects/p/site-export" />);
  };
  expect(shown(['Номер пломбы'])).toContain('Источник проекта закрыл поля: Номер пломбы.');
  expect(shown()).not.toContain('Источник проекта закрыл поля');
});
