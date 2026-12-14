// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WallboardButton } from './wallboard';

describe('wallboard full screen', () => {
  let host: HTMLDivElement;
  let board: HTMLElement;
  let current: Element | null;
  let enter: ReturnType<typeof vi.fn>;
  let exit: ReturnType<typeof vi.fn>;
  let root: ReturnType<typeof createRoot>;

  beforeEach(async () => {
    Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
    host = document.createElement('div');
    board = document.createElement('section');
    document.body.append(host, board);
    current = null;
    Object.defineProperty(document, 'fullscreenElement', {configurable: true, get: () => current});
    enter = vi.fn(async () => {current = board; document.dispatchEvent(new Event('fullscreenchange'));});
    exit = vi.fn(async () => {current = null; document.dispatchEvent(new Event('fullscreenchange'));});
    Object.defineProperty(board, 'requestFullscreen', {configurable: true, value: enter});
    Object.defineProperty(document, 'exitFullscreen', {configurable: true, value: exit});
    root = createRoot(host);
    await act(async () => {root.render(<WallboardButton target={{current: board}} />);});
  });
  afterEach(async () => {
    await act(async () => {root.unmount();});
    host.remove(); board.remove();
    vi.restoreAllMocks();
  });
  it('enters and exits with a keyboard-accessible button and reflects Escape', async () => {
    const button = host.querySelector('button')!;
    expect(button.textContent).toContain('На весь экран');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {button.click();});
    expect(enter).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.textContent).toContain('Выйти');
    await act(async () => {current = null; document.dispatchEvent(new Event('fullscreenchange'));});
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {button.click();});
    await act(async () => {button.click();});
    expect(exit).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });
  it('exits on Escape when the browser does not perform its default exit', async () => {
    const button = host.querySelector('button')!;
    await act(async () => {button.click();});
    await act(async () => {document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));});
    expect(exit).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });
  it('does not report an error if a concurrent native Escape already exited', async () => {
    const button = host.querySelector('button')!;
    await act(async () => {button.click();});
    exit.mockImplementationOnce(async () => {current = null; document.dispatchEvent(new Event('fullscreenchange')); throw new Error('already exited');});
    await act(async () => {document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));});
    expect(exit).toHaveBeenCalledOnce();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
  it('announces failure to exit on Escape while still full screen', async () => {
    const button = host.querySelector('button')!;
    await act(async () => {button.click();});
    exit.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));});
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Не удалось');
  });
  it('announces denied or unsupported requests and permits retry', async () => {
    enter.mockRejectedValueOnce(new Error('denied'));
    const button = host.querySelector('button')!;
    await act(async () => {button.click();});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Не удалось');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {button.click();});
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });
});
