import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Action, WebhookSubscription } from '@taskcup/shared';
import { Language } from '../../i18n';
import { useSession } from '../../session';
import { usePages } from '../../ui/hooks';
import { actorChange } from '../webhooks/form-data';
import { WebhookForm } from '../webhooks/forms';
import { MailQueue } from '../mail/MailQueue';
import { Accounts } from './Accounts';
import { TokensPage } from './Tokens';

vi.mock('../../session', () => ({useSession: vi.fn()}));
vi.mock('../../ui/hooks', async original => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(() => ({data: undefined, refresh: vi.fn()})),
}));

function as(actions: Action[]) {
  vi.mocked(useSession).mockReturnValue({user: {id: 'u1', name: 'Пример Владельца', actions}} as unknown as ReturnType<typeof useSession>);
}
const render = (node: ReactElement) =>
  renderToStaticMarkup(<MemoryRouter><Language value="ru">{node}</Language></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(usePages).mockReturnValue({items: [], loaded: true, hasMore: false, busy: false, more: vi.fn(), error: undefined});
});

it('explains what to do next on empty token, service account and mail queue screens', () => {
  as(['tokens.self', 'tokens.admin', 'tokens.accounts', 'mail.admin']);
  expect(render(<TokensPage />)).toContain('Создайте токен, чтобы вызывать API из скриптов и CI');
  expect(render(<TokensPage admin />)).toContain('Здесь появятся токены пользователей и сервисных учёток');
  expect(render(<Accounts />)).toContain('Создайте учётку для внешней системы');
  expect(render(<MailQueue />)).toContain('Письма появятся здесь после событий в задачах');
});

const subscription = {
  id: 'w1', projectId: 'p1', ownerId: 'u1', actorId: 'a1', name: 'Склад', url: 'https://hooks.example.test/stock',
  events: ['issue.created'], tql: '', enabled: true, state: 'active', pauseReason: null, secretConfigured: true,
  previousSecretUntil: null, createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z',
  failureSince: null, lastSuccessAt: null, lastFailureAt: null,
} as WebhookSubscription;

it('offers service accounts by name instead of a raw identifier field', () => {
  as(['webhook.manage', 'tokens.accounts']);
  vi.mocked(usePages).mockReturnValue({items: [{id: 'a2', name: 'Робот склада', serviceAccount: true}], loaded: true,
    hasMore: false, busy: false, more: vi.fn(), error: undefined});
  const html = render(<WebhookForm path="/admin/webhooks" project={false} close={vi.fn()} saved={vi.fn()} />);
  expect(html).toContain('Робот склада');
  expect(html).toContain('От имени владельца вебхука');
  expect(html).not.toContain('ID сервисной учётки');
  expect(usePages).toHaveBeenCalledWith('/service-accounts', 0);
});

it('hides the delivery account from people who cannot assign service accounts', () => {
  as(['webhook.manage']);
  const html = render(<WebhookForm path="/admin/webhooks" current={subscription} project={false} close={vi.fn()} saved={vi.fn()} />);
  expect(html).not.toContain('name="actorId"');
  expect(usePages).not.toHaveBeenCalledWith('/service-accounts', 0);
});

it('keeps the assigned delivery account when the field was not offered', () => {
  expect(actorChange('a1', undefined)).toBeUndefined();
  expect(actorChange('a1', 'a1')).toBeUndefined();
  expect(actorChange('a1', '')).toEqual({actorId: null});
  expect(actorChange('', 'A2')).toEqual({actorId: 'a2'});
});
