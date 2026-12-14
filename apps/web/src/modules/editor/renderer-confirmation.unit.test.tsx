// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { send } from '../../client';
import { Language } from '../../i18n';
import { RendererForm } from './TextFields';

vi.mock('../../client', () => ({ send: vi.fn() }));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const host = document.createElement('div');
document.body.append(host);
const root = createRoot(host);
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it('prompts for acknowledgement before saving and resets it when another field changes', async () => {
  const saved = {renderers: {description: 'rich', comment: 'rich'}} as const;
  const next = {renderers: {description: 'plain', comment: 'plain'}};
  const stored = vi.fn();
  vi.mocked(send).mockResolvedValue(next);
  act(() => root.render(<Language value="ru"><RendererForm saved={saved} path="/settings" canWrite stored={stored}/></Language>));
  const save = host.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const choosePlain = (field: string) => act(() => host.querySelector<HTMLInputElement>('input[name=' + field + '][value=plain]')!.click());
  const ack = () => host.querySelector<HTMLInputElement>('input[type=checkbox]')!;

  choosePlain('description');
  expect(host.textContent).toContain('форматирование будет потеряно');
  expect(save.disabled).toBe(true);
  act(() => ack().click());
  expect(save.disabled).toBe(false);
  choosePlain('comment');
  expect(ack().checked).toBe(false);
  expect(save.disabled).toBe(true);
  act(() => ack().click());
  await act(async () => {save.click();});
  expect(send).toHaveBeenCalledWith('/settings', 'PATCH', expect.anything(), {...next, confirmLoss: true});
  expect(stored).toHaveBeenCalledWith(next);
});
