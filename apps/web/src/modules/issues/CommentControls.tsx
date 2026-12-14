import {useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {commentReactionSchema, type CommentVisibility, type IssueComment} from '@taskcup/shared';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Glyph} from '../../ui/editor/icons';
import {emojis, findEmoji} from '../../ui/editor/emoji';

export type CommentAudienceOption = {visibility:CommentVisibility; name?:string};
export const publicComment:CommentVisibility = {type:'public'};
export const audienceKey = (visibility:CommentVisibility) => visibility.type + ('id' in visibility ? ':'+visibility.id : '');
const defaultRoleNames:Record<string, MessageKey> = {
  admin:'permissions.defaultAdmin', member:'permissions.defaultMember', viewer:'permissions.defaultViewer',
};

export function useCommentAudienceLabel(options:readonly CommentAudienceOption[]) {
  const {t} = useText();
  return (visibility:CommentVisibility) => {
    if (!('id' in visibility)) return t(`issues.comment.${visibility.type}`);
    const role = visibility.type === 'role' && Object.hasOwn(defaultRoleNames,visibility.id) ? defaultRoleNames[visibility.id] : undefined;
    const name = role ? t(role) : options.find(option => audienceKey(option.visibility) === audienceKey(visibility))?.name;
    return name ? t(visibility.type === 'role' ? 'issues.comment.roleName' : 'issues.comment.groupName',{name})
      : t(`issues.comment.${visibility.type}`);
  };
}

export function CommentAudience({options, selected, onlyPublic, choose}: {
  options:readonly CommentAudienceOption[]; selected:CommentVisibility; onlyPublic:boolean; choose:(visibility:CommentVisibility)=>void;
}) {
  const {t} = useText();
  const label = useCommentAudienceLabel(options);
  const key = audienceKey(selected);
  return <label className="issue-comment-audience">
    <Icon name={selected.type === 'public' ? 'globe' : 'lock'} />
    <select aria-label={t('issues.comment.visibility')} title={label(selected)} value={key} onChange={event => {
      const match = options.find(option => audienceKey(option.visibility) === event.target.value);
      if (match) choose(match.visibility);
    }}>
      {!options.some(option => audienceKey(option.visibility) === key) && <option value={key} disabled>{label(selected)}</option>}
      {options.map(({visibility}) => <option key={audienceKey(visibility)} value={audienceKey(visibility)}
        disabled={onlyPublic && visibility.type !== 'public'}>{label(visibility)}</option>)}
    </select>
  </label>;
}

const quickEmoji = {
  'thumbs-up':'👍', heart:'❤️', laugh:'😄', celebrate:'🎉', eyes:'👀', thinking:'🤔',
} as const;
type QuickReaction = keyof typeof quickEmoji;
const quickReactions = Object.keys(quickEmoji) as QuickReaction[];

function isQuickReaction(reaction:string): reaction is QuickReaction {
  return Object.hasOwn(quickEmoji,reaction);
}

function CommentEmojiBrowser({id,name,reacted,pick}: {
  id:string; name:(reaction:string)=>string; reacted:(reaction:string)=>boolean; pick:(reaction:string)=>void;
}) {
  const {t} = useText();
  const [query,setQuery] = useState('');
  const results = useId();
  const typed = query.trim();
  const matches = typed && !isQuickReaction(typed) && commentReactionSchema.safeParse(typed).success
    ? [typed] : findEmoji(typed,emojis.length).map(entry => entry.text);
  function reactionFor(glyph:string) {
    const parsed = commentReactionSchema.safeParse(glyph);
    return parsed.success ? parsed.data : glyph;
  }
  return <div id={id} className="rt-emoji-picker issue-emoji-browser">
    <input type="search" value={query} maxLength={96} autoFocus aria-label={t('issues.editor.emojiSearch')}
      placeholder={t('issues.editor.emojiSearch')} aria-controls={results} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.nativeEvent.isComposing || !matches[0]) return;
        event.preventDefault();
        pick(reactionFor(matches[0]));
      }} />
    <div id={results} className="rt-emoji-grid" role="group" aria-label={t('issues.editor.emojiList')}>
      {matches.map(glyph => {
        const reaction = reactionFor(glyph);
        const label = name(reaction);
        return <button type="button" key={glyph} aria-label={label} title={label} aria-pressed={reacted(reaction)}
          onClick={() => pick(reaction)}>{glyph}</button>;
      })}
    </div>
    {!matches.length && <p className="rt-empty" role="status">{t('issues.editor.emojiEmpty')}</p>}
  </div>;
}

export function CommentReactions({comment,path,canReact,refresh,children}: {
  comment:IssueComment; path:string; canReact:boolean; refresh:()=>void; children?:ReactNode;
}) {
  const {t,number} = useText();
  const task = useTask();
  const [mode,setMode] = useState<'quick'|'all'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLButtonElement>(null);
  const id = useId();
  const expanded = useId();
  const reactions = comment.reactions;
  useLayoutEffect(() => {if (mode === 'quick') first.current?.focus();},[mode]);
  if (!canReact && !reactions.length && !children) return null;

  function name(reaction:string) {
    if (isQuickReaction(reaction)) return t(`issues.comment.emoji.${reaction}`);
    return t('issues.comment.emojiOther',{emoji:reaction});
  }
  const reacted = (reaction:string) => reactions.some(item => item.reaction === reaction && item.reacted);
  function close() {
    setMode(undefined);
    trigger.current?.focus();
  }
  function setReaction(reaction:string, reacted: boolean, source?:HTMLButtonElement) {
    if (task.busy) return;
    void task.run(async () => {
      await command(path+'/reactions/'+encodeURIComponent(reaction),reacted ? 'PUT' : 'DELETE');
      const disappearing = !reacted && reactions.some(item => item.reaction === reaction && item.count === 1);
      if (disappearing && source && document.activeElement === source) trigger.current?.focus();
      refresh();
    });
  }
  function pick(reaction:string) {
    close();
    setReaction(reaction,!reacted(reaction));
  }
  return <div className="issue-comment-toolbar" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setMode(undefined);
  }} onKeyDown={event => {
    if (!mode || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <div className="issue-comment-tools">
      {(canReact || reactions.length > 0) && <div className="issue-comment-reactions" role="group" aria-label={t('issues.comment.reactions')}>
        {reactions.map(({reaction,count,reacted}) => {
          const label = t('issues.comment.reactionCount',{name:name(reaction),count:number(count)});
          const content = <><span aria-hidden="true">{isQuickReaction(reaction) ? quickEmoji[reaction] : reaction}</span><span aria-hidden="true">{number(count)}</span></>;
          return canReact ? <button type="button" className="issue-reaction" key={reaction} aria-label={label} title={label}
            aria-pressed={reacted} aria-disabled={task.busy} onClick={event => setReaction(reaction,!reacted,event.currentTarget)}>{content}</button>
            : <span key={reaction} className="issue-reaction" role="img" aria-label={label} title={label}>{content}</span>;
        })}
        {canReact && <button type="button" className="issue-reaction issue-reaction-add" ref={trigger} aria-label={t('issues.comment.reaction')}
          title={t('issues.comment.reaction')} aria-expanded={Boolean(mode)} aria-controls={mode ? id : undefined}
          aria-disabled={task.busy} onClick={() => {if (!task.busy) setMode(mode ? undefined : 'quick');}}><Glyph name="emoji" /></button>}
      </div>}
      {children}
    </div>
    {mode && canReact && <div id={id} className="issue-reaction-options">
      <div className="issue-reaction-picker" role="group" aria-label={t('issues.comment.reactionChoose')}>
        {quickReactions.map((reaction,index) => (
          <button type="button" className="issue-reaction" key={reaction} ref={index === 0 ? first : undefined}
            aria-label={name(reaction)} title={name(reaction)} aria-pressed={reacted(reaction)} onClick={() => pick(reaction)}>
            <span aria-hidden="true">{quickEmoji[reaction]}</span>
          </button>
        ))}
        <button type="button" className="text-btn issue-reaction-all" aria-expanded={mode === 'all'}
          aria-controls={mode === 'all' ? expanded : undefined} onClick={() => setMode(mode === 'all' ? 'quick' : 'all')}>
          {t('issues.comment.emojiAll')}
        </button>
      </div>
      {mode === 'all' && <CommentEmojiBrowser id={expanded} name={name} reacted={reacted} pick={pick} />}
    </div>}
    <Notice error={task.error}/>
  </div>;
}
