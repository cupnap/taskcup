// @vitest-environment jsdom
import {worklogDurationParts, type IssueComment} from '@taskcup/shared';
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it, vi} from 'vitest';
import {BoardCardFields} from '../modules/boards/card-presentation';
import {CommentReactions} from '../modules/issues/CommentControls';
import {monthWeeks} from '../modules/views/schedule-model';
import {durationDraft, durationInput} from '../modules/worklog/presentation';
import {Language} from './index';

describe('regional formatting of interface values', () => {
  it('uses the first weekday for the selected locale', () => {
    expect(monthWeeks('2026-12-01', 'de')[0]?.[0]).toBe('2026-11-30');
    expect(monthWeeks('2026-12-01', 'ja')[0]?.[0]).toBe('2026-11-29');
    expect(monthWeeks('2026-12-01', 'fa')[0]?.[0]).toBe('2026-11-28');
    expect(monthWeeks('2026-12-01', 'de', 0)[0]?.[0]).toBe('2026-11-29');
  });

  it('formats a board estimate with localized units before time-tracking settings arrive', () => {
    const markup = renderToStaticMarkup(
      <Language value="de">
        <BoardCardFields fields={[{id: 'remainingEstimate', value: 1800}]} />
      </Language>,
    );
    expect(markup).toContain(new Intl.NumberFormat('de', {
      style: 'unit', unit: 'minute', unitDisplay: 'narrow',
    }).format(30));
  });

  it('round-trips a duration with Persian digits', () => {
    const locale = 'fa';
    const draft = durationDraft(3630, locale);
    expect(worklogDurationParts(durationInput(draft))).toMatchObject({h: 1, m: 0.5});
  });

  it('uses the Japanese reaction label for a known emoji', async () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const comment = {reactions: [{reaction: '🚀', count: 1, reacted: false}]} as IssueComment;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () => root.render(<Language value="ja">
        <CommentReactions comment={comment} path="/comments/comment" canReact={false} refresh={() => {}} />
      </Language>));
      await act(async () => vi.dynamicImportSettled());
      expect(host.querySelector('.issue-reaction')?.getAttribute('aria-label')).toContain('絵文字 🚀');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
