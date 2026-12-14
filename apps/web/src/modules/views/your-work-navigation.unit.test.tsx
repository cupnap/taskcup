import {renderToStaticMarkup} from 'react-dom/server';
import {MemoryRouter} from 'react-router-dom';
import {expect, it, vi} from 'vitest';
import type {Action} from '@taskcup/shared';
import {useSession} from '../../session';
import {YourWork} from './YourWork';
import {navigationHref} from './navigation-state';

vi.mock('../../registry', () => ({
  features: [{
    yourWorkPages: [{
      id: 'agent-sessions', label: 'workspace.users', permission: 'admin.users.manage',
      element: <div id="agent-session-fixture" />,
    }],
  }],
}));
vi.mock('../../session', () => ({useSession: vi.fn()}));

function display(actions: Action[]) {
  vi.mocked(useSession).mockReturnValue({
    user: {id: 'viewer', name: 'Читатель', actions},
  } as ReturnType<typeof useSession>);
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/your-work?section=agent-sessions']}><YourWork /></MemoryRouter>,
  );
}

it('the Agent Sessions integration renders a registered Your Work section only for granted users', () => {
  const allowed = display(['views.personal.read', 'admin.users.manage']);
  expect(allowed).toContain('href="/your-work?section=agent-sessions"');
  expect(allowed).toContain('id="agent-session-fixture"');
  const denied = display(['views.personal.read']);
  expect(denied).not.toContain('href="/your-work?section=agent-sessions"');
  expect(denied).not.toContain('id="agent-session-fixture"');
  expect(denied).toMatch(/aria-current="page" href="\/your-work\?section=assigned"/);
});

it('a starred plan links to its workspace path', () => {
  expect(navigationHref({kind: 'plan', id: '0f8646f7-b8a8-4fef-bc81-7744e52796b7'}))
    .toBe('/plans/0f8646f7-b8a8-4fef-bc81-7744e52796b7');
});
