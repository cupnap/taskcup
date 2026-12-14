import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Language } from './i18n';
import { SessionError } from './session';

describe('session start failure', () => {
  it('explains the failure and offers a retry instead of a bare notice', () => {
    const markup = renderToStaticMarkup(
      <Language value="ru"><SessionError error="NETWORK" retry={vi.fn()} /></Language>,
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toMatch(/<button[^>]*type="button"[^>]*>Повторить<\/button>/);
  });
});
