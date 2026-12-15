import {RegionalTimestamp} from '../../ui/RegionalTimestamp';
import {useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type Ref} from 'react';
import {
  commentOrderSchema, createIssueCommentSchema, documentReferences,
  emptyDocument, idSchema, plainTextDocument, updateIssueCommentSchema,
  type CommentVisibility, type EditorRenderer, type Issue, type IssueActivityItem, type IssueActivityKind, type IssueComment,
} from '@taskcup/shared';
import { command, send } from '../../client';
import {LoginProofStatus, useLoginProof} from '../mfa/LoginProof';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import {useProjectEvents} from '../../realtime';
import { Avatar, Loading, Notice } from '../../ui/components';
import { blankValue, DiscardConfirm, draftKey, readDraft, sameValue, savedDraftValue, type DraftValue, type ViewMedia } from '../../ui/editor';
import { ConflictPanel, useVersionedDraft } from '../../ui/editor/Conflict';
import { codeOf, useResource, useTask } from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import { useChecklistTemplates, useFieldRenderer, useReadyFieldRenderer } from '../editor/api';
import { EditorSettingsStatus, useEditRenderer } from './editor-state';
import { useKeyboardCommand } from '../keyboard/commands';
import { PluginFrame, useModules, usePluginTitle } from '../plugin-host/PluginSlots';
import { attachmentUrl, issuePath, uploadAttachment, useIssueMedia, useLiveIssuePages } from './api';
import {useDemoMode} from '../demo/Demo';
import { IssueText, More } from './common';
import { IssueLinkPreviews } from '../plugin-host/IssueLinkPreviews';
import {History} from './ActivityHistory';
import { IssueTextField } from './MentionEditor';
import {audienceKey, CommentAudience, CommentReactions, publicComment, useCommentAudienceLabel, type CommentAudienceOption} from './CommentControls';
import {WorklogActivityAction, WorklogActivityEntry} from '../worklog/IssueTimeTracking';
import {useWorklogSettings} from '../worklog/presentation';
import {IssueApprovalHistory} from '../workflow/approvals';

const kinds: (IssueActivityKind | 'approvals')[] = ['all', 'comments', 'history', 'worklog', 'approvals'];
const commentAnchor = '#comment-';
const defaultAudiences = [{visibility:publicComment}];
const quickReplies = [
  ['issues.comment.replyLooksGood','issues.comment.replyLooksGoodText'],
  ['issues.comment.replyHelp','issues.comment.replyHelp'],
  ['issues.comment.replyThanks','issues.comment.replyThanksText'],
] as const;

export function IssueActivity({issue, version, refresh, commentHash}: {
  issue: Issue;
  version: number;
  refresh: () => void;
  commentHash?: string;
}) {
  const {t} = useText();
  const {user} = useSession();
  const demo = useDemoMode();
  const pluginTitle=usePluginTitle();
  const {data: timeSettings} = useWorklogSettings();
  const parsed = idSchema.safeParse(commentHash?.startsWith(commentAnchor) && commentHash.slice(commentAnchor.length));
  const commentId = parsed.success ? parsed.data.toLowerCase() : undefined;
  const [filter, setFilter] = useState<{commentId?: string; kind: IssueActivityKind | 'approvals'}>();
  const [selectedPlugin,setSelectedPlugin]=useState<{commentId?:string;url:string}>();
  const pluginContext={slot:'issue.activity' as const,projectId:issue.projectId,issueId:issue.id,issueKey:issue.key};
  const modules=useModules(pluginContext,!demo);
  const module=selectedPlugin?.commentId===commentId?modules.find(item=>item.url===selectedPlugin?.url):undefined;
  const kind = filter && filter.commentId === commentId ? filter.kind : commentId ? 'comments' : 'all';
  const [order,setOrder] = useState<(typeof commentOrderSchema.options)[number]>('newest');
  const [composerFocus, setComposerFocus] = useState(0);
  const canComment = !issue.archived && !issue.archivedAt && issue.actions.includes('issue.comment');
  useKeyboardCommand(canComment ? {
    id: 'comment-issue', label: t('issues.addComment'), keys: 'm', group: 'issue',
    run: () => {
      setSelectedPlugin(undefined);
      if (kind !== 'comments' && kind !== 'all') setFilter({commentId, kind: 'comments'});
      setComposerFocus(count => count + 1);
    },
  } : undefined);
  const path = issuePath(issue.key);
  const approvals = kind === 'approvals';
  const sortable = kind === 'all' || kind === 'comments';
  const result = useLiveIssuePages<IssueActivityItem>(approvals || module ? null : path + '/activity?' + new URLSearchParams(sortable ? {kind,order} : {kind}), version);
  const audienceResource = useResource<CommentAudienceOption[]>(user && !user.anonymous ? path+'/comments/visibility-options' : null);
  const audiences = audienceResource.data ?? defaultAudiences;
  useProjectEvents(issue.projectId, () => {}, audienceResource.refresh);
  const id = useId();
  const section = useRef<HTMLElement>(null);
  const [deletedWorklogs, setDeletedWorklogs] = useState<ReadonlySet<string>>(new Set());
  const restoreWorklogFocus = useRef(false);
  useEffect(() => {
    if (restoreWorklogFocus.current) {
      restoreWorklogFocus.current = false;
      section.current?.querySelector<HTMLElement>('.issue-segments button[aria-pressed="true"]')?.focus();
    }
    if (deletedWorklogs.size && result.loaded) {
      const displayed = result.items.filter(row => row.kind === 'worklog' && deletedWorklogs.has(row.id));
      if (displayed.length !== deletedWorklogs.size) setDeletedWorklogs(new Set(displayed.map(row => row.id)));
    }
  }, [deletedWorklogs, result.loaded, result.items]);
  const lastFocused = useRef<string | undefined>(undefined);
  const inPage = result.items.some((row) => row.kind === 'comment' && row.id === commentId);
  const standalone = commentId && (kind === 'all' || kind === 'comments') && !inPage ? path + '/comments/' + commentId : null;
  const linked = useResource<IssueComment>(standalone);
  const knownVersion = useRef(version);
  useEffect(() => {
    if (knownVersion.current === version) return;
    knownVersion.current = version;
    if (standalone) linked.refresh();
  }, [version, standalone, linked]);
  const currentRows = deletedWorklogs.size
    ? result.items.filter(row => row.kind !== 'worklog' || !deletedWorklogs.has(row.id)) : result.items;
  const rows = linked.data && standalone ? [
    {id: linked.data.id, createdAt: linked.data.createdAt, kind: 'comment' as const, comment: linked.data},
    ...currentRows,
  ] : currentRows;
  const targetVisible = inPage || Boolean(linked.data && standalone);
  const media = useIssueMedia(issue.key, rows.map((row) => row.kind === 'comment' ? row.comment.bodyDocument : undefined), version);
  const activityList = useRef<HTMLUListElement>(null);
  function moveActivity(offset: -1 | 1) {
    const items = Array.from(activityList.current?.children ?? []);
    const active = items.findIndex(item => item.contains(document.activeElement));
    const next = items[active < 0 ? (offset > 0 ? 0 : items.length - 1) : active + offset];
    if (next instanceof HTMLElement) next.focus();
    else if (offset > 0 && result.hasMore && !result.busy) result.more();
  }
  useKeyboardCommand(rows.length ? {
    id: 'next-activity', label: t('issues.nextActivity'), keys: 'n', group: 'navigation', run: () => moveActivity(1),
  } : undefined);
  useKeyboardCommand(rows.length ? {
    id: 'previous-activity', label: t('issues.previousActivity'), keys: 'p', group: 'navigation', run: () => moveActivity(-1),
  } : undefined);

  useEffect(() => {
    if (!commentId) lastFocused.current = undefined;
    if (!commentId || !targetVisible || commentId === lastFocused.current) return;
    const target = section.current?.querySelector<HTMLElement>('#comment-' + commentId);
    if (!target) return;
    lastFocused.current = commentId;
    target.focus({preventScroll: true});
    target.scrollIntoView({block: 'nearest'});
  }, [commentId, targetVisible, kind]);

  return (
    <section className="issue-section" aria-labelledby={id} ref={section}>
      <div className="issue-activity-heading">
        <h3 id={id}>{t('issues.activity')}</h3>
        {sortable && <select className="issue-comment-order" aria-label={t('issues.comment.order')} value={order}
          onChange={event => setOrder(commentOrderSchema.parse(event.target.value))}>
          {commentOrderSchema.options.map(item => <option key={item} value={item}>{t(`issues.comment.${item}`)}</option>)}
        </select>}
      </div>
      <div className="issue-segments" aria-label={t('issues.activity')} role="group">
        {kinds.filter(item => !demo || item !== 'worklog').map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={!module && item === kind}
            onClick={() => {setSelectedPlugin(undefined);setComposerFocus(0);setFilter({commentId, kind: item});}}
          >{t(item === 'worklog' ? 'worklog.activity' : item === 'approvals' ? 'workflow.approvals' : `issues.activity.${item}`)}</button>
        ))}
        {modules.map(item=><button className="plugin-activity-tab" key={item.url} type="button" aria-pressed={item===module}
          onClick={()=>setSelectedPlugin({commentId,url:item.url})}>{pluginTitle(item)}</button>)}
      </div>
      {module ? <PluginFrame key={module.url} item={module} context={pluginContext}/> : approvals ? <IssueApprovalHistory issue={issue} refresh={refresh}/> : <>
      {(kind === 'all' || kind === 'comments') && issue.actions.includes('issue.comment') && (
        <CommentEditor key={issue.id} issue={issue} path={path + '/comments'} afterSave={refresh} mediaName={media.name}
          focusRequest={composerFocus} audiences={audiences} audienceError={audienceResource.error} />
      )}
      {kind === 'worklog' && <WorklogActivityAction issue={issue} settings={timeSettings} refresh={refresh} />}
      <Notice error={result.error} />
      {standalone && linked.error === 'NOT_FOUND'
        ? <p className="issue-muted" role="status">{t('issues.missingLinkedComment')}</p>
        : <Notice error={linked.error} />}
      {(!result.loaded && !result.error) || (standalone && !linked.data && !linked.error && result.loaded) ? <Loading /> : null}
      {result.loaded && !rows.length && !standalone && <p className="issue-muted">{t(kind === 'worklog' ? 'worklog.emptyActivity' : kind === 'comments' ? 'issues.comment.empty' : 'issues.noActivity')}</p>}
      {rows.length > 0 && (
        <ul className="issue-activity-list" ref={activityList}>
          {rows.map((row) => (
            <li key={row.kind + ':' + row.id} id={row.kind === 'comment' ? 'comment-' + row.id : undefined}
              tabIndex={-1}>
              {row.kind === 'comment'
                ? <Comment issue={issue} comment={row.comment} refresh={refresh} media={media.media} mediaName={media.name}
                    audiences={audiences} audienceError={audienceResource.error} />
                : row.kind === 'worklog'
                  ? <WorklogActivityEntry issue={issue} entry={row.worklog} settings={timeSettings} refresh={refresh}
                    afterRemove={() => {
                      restoreWorklogFocus.current = true;
                      setDeletedWorklogs(before => new Set([...before,row.id]));
                      refresh();
                    }} />
                  : <History row={row.history} worklog={timeSettings} audiences={audiences} />}
            </li>
          ))}
        </ul>
      )}
      {result.hasMore && <More busy={result.busy} more={result.more} />}
      </>}
    </section>
  );
}

type CommentEditorProps = {
  issue: Issue; path: string; comment?: IssueComment; afterSave: () => void; reload?: () => void; cancel?: () => void;
  media?: (id: string) => ViewMedia | undefined; mediaName?: (id: string) => string | undefined;
  audiences:readonly CommentAudienceOption[]; audienceError?:string;
  focusRequest?: number;
};

function CommentEditor(props: CommentEditorProps) {
  const {t} = useText();
  const {user} = useSession();
  const key = user ? draftKey({user: user.id, scope: props.issue.key, field: props.comment ? 'comment:' + props.comment.id : 'comment'}) : undefined;
  const [reply,open] = useState(() => props.comment || props.focusRequest || (key && readDraft(key)) ? '' : undefined);
  const renderer = useReadyFieldRenderer(props.issue.projectId, 'comment');
  const placeholder = useRef<HTMLButtonElement>(null);
  const focusOnClose = useRef(false);
  useLayoutEffect(() => {
    if (reply === undefined && focusOnClose.current) {
      focusOnClose.current = false;
      placeholder.current?.focus();
    }
  },[reply]);
  const form = useRef<HTMLFormElement>(null);
  const {focusRequest} = props;
  useEffect(() => {
    if (!focusRequest) return;
    open(current => current ?? '');
    form.current?.querySelector<HTMLElement>('textarea,[contenteditable="true"]')?.focus();
  }, [focusRequest]);
  if (reply === undefined) {
    return (
      <div className="issue-comment-composer">
        <Avatar name={user?.name ?? ''} />
        <div>
          <button ref={placeholder} type="button" className="issue-comment-placeholder" onClick={() => open('')}>
            {t('issues.editor.commentPlaceholder')}
          </button>
          {!user?.anonymous && <div className="issue-comment-quick-replies" role="group" aria-label={t('issues.comment.quickReplies')}>
            {quickReplies.map(([label,body]) => <button key={label} type="button" className="issue-comment-reply"
              onClick={() => open(t(body))}>{t(label)}</button>)}
          </div>}
        </div>
      </div>
    );
  }
  return <CommentEditSession {...props} availableRenderer={renderer} formRef={form} draftKey={key} reply={reply} close={() => {
    if (props.cancel) props.cancel();
    else {
      focusOnClose.current = true;
      open(undefined);
    }
  }} />;
}

type CommentFormProps = CommentEditorProps & {draftKey?: string; reply: string; formRef: Ref<HTMLFormElement>; close: () => void};

function CommentEditSession({availableRenderer, ...props}: CommentFormProps & {
  availableRenderer: ReturnType<typeof useReadyFieldRenderer>;
}) {
  const {t} = useText();
  const renderer = useEditRenderer(availableRenderer);
  return typeof renderer === 'string'
    ? <CommentForm {...props} renderer={renderer}/>
    : <>
      <EditorSettingsStatus projectId={props.issue.projectId} error={renderer}/>
      <button className="btn" type="button" onClick={props.close}>{t('issues.cancel')}</button>
    </>;
}

function CommentForm({
  issue, path, comment, afterSave, reload, close, draftKey: key, media, mediaName, audiences, audienceError, reply, renderer, formRef,
}: CommentFormProps & {renderer: EditorRenderer}) {
  const {t} = useText();
  const templates = useChecklistTemplates(issue.projectId);
  const task = useTask();
  const {user} = useSession();
  const proof = useLoginProof(path + '/captcha');
  const saved = savedDraftValue(comment?.bodyDocument ?? emptyDocument(), renderer, comment?.body ?? '');
  const edit = useVersionedDraft(key, saved, comment?.version,
    reply ? savedDraftValue(plainTextDocument(reply),renderer,reply) : saved);
  const {initial, value, setValue, draft} = edit;
  const [confirming, setConfirming] = useState(false);
  const [uploads,setUploads] = useState<{pending:number; ids:string[]}>({pending:0,ids:[]});
  const defaultAudience = comment?.visibility ?? publicComment;
  const audience = value.commentVisibility ?? defaultAudience;
  const audienceLabel = useCommentAudienceLabel(audiences);
  const unavailable = Boolean(value.commentVisibility && !audiences.some(option => audienceKey(option.visibility) === audienceKey(audience)));
  const newMedia = value.doc && documentReferences(value.doc).mediaIds.some(id => uploads.ids.includes(id));
  const onlyPublic = uploads.pending > 0 || Boolean(newMedia);
  const attach = !useDemoMode() && !comment?.internal && issue.actions.includes('issue.attach') && audience.type === 'public';
  const cannotSave = blankValue(value) || unavailable || uploads.pending > 0 || (audience.type !== 'public' && onlyPublic);
  async function upload(file:File) {
    setUploads(previous => ({...previous,pending:previous.pending+1}));
    try {
      const uploaded = await uploadAttachment(issue.key,file);
      setUploads(previous => ({...previous,ids:[...previous.ids,uploaded.id]}));
      return uploaded;
    } finally {
      setUploads(previous => ({...previous,pending:previous.pending-1}));
    }
  }
  function chooseAudience(next:CommentVisibility) {
    setValue({...value,commentVisibility:audienceKey(next) === audienceKey(defaultAudience) ? undefined : next});
  }
  function changeText(next:DraftValue) {
    setValue({...next,commentVisibility:value.commentVisibility});
  }
  const show = (shown: typeof value) => (
    <>
      <p className="issue-muted">{audienceLabel(shown.commentVisibility ?? defaultAudience)}</p>
      <IssueText renderer={shown.doc ? 'rich' : 'plain'} text={shown.text ?? ''}
        document={shown.doc ?? emptyDocument()} mentions={comment?.mentions} media={media} />
    </>
  );
  function store(version?: number) {
    const body = value.doc ?? value.text;
    if (cannotSave || task.busy) return;
    const visibility = value.commentVisibility;
    void task.run(async () => {
      if (user?.anonymous && !await proof.solve()) return;
      try {
        await (version === undefined
          ? send<IssueComment>(path, 'POST', createIssueCommentSchema, {body,captcha:proof.take(),...(visibility && {visibility})})
          : send<IssueComment>(path, 'PATCH', updateIssueCommentSchema, {body,version,...(visibility && {visibility})}));
      } catch (error) {
        if (codeOf(error) === 'CONFLICT' && version !== undefined) {
          edit.raise();
          reload?.();
        }
        throw error;
      }
      proof.reset();
      draft.finish();
      close();
      afterSave();
    });
  }
  function submit(event?: FormEvent) {
    event?.preventDefault();
    if (cannotSave || task.busy) return;
    if (sameValue(value, initial)) {
      draft.finish();
      close();
    } else if (edit.stale) edit.raise();
    else store(comment?.version);
  }
  function cancel() {
    if (!sameValue(value, initial) && !blankValue(value)) setConfirming(true);
    else {
      draft.finish();
      close();
    }
  }
  return (
    <form ref={formRef} className="issue-comment-editor issue-comment-form" onSubmit={submit} onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.target instanceof HTMLElement && event.target.isContentEditable) return;
      event.stopPropagation();
      cancel();
    }}>
      <IssueTextField label={t(comment ? 'issues.field.comment' : 'issues.addComment')} value={value} onChange={changeText} draft={draft}
        scope={{issueKey: issue.key, projectId: issue.projectId}} people={comment?.mentions} rows={comment ? 4 : 3} autoFocus={!edit.conflict}
        placeholder={t('issues.editor.commentPlaceholder')} mediaName={mediaName} mediaUrl={(id) => attachmentUrl(issue.key, id)}
        templates={templates} upload={attach ? upload : undefined}
        uploadHint={attach ? undefined : audience.type === 'public' ? 'issues.editor.uploadForbidden' : 'issues.comment.uploadPrivate'} onSubmit={() => submit()} onEscape={cancel} />
      {audienceError && <Notice error={audienceError} />}
      {unavailable && <p className="issue-muted" role="status">{t('issues.comment.audienceUnavailable')}</p>}
      {newMedia && <p className="issue-muted" role="status">{t('issues.comment.uploadVisibility')}</p>}
      <LoginProofStatus state={proof.state} posting />
      {edit.conflict && comment ? (
        <ConflictPanel current={show(saved)} mine={show(value)} busy={task.busy || !edit.stale}
          keepMine={() => {
            edit.keepMine();
            store(comment.version);
          }} takeCurrent={edit.takeCurrent} />
      ) : <Notice error={task.error === 'CONFLICT' && comment ? undefined : task.error} />}
      {confirming ? (
        <DiscardConfirm discard={() => {draft.finish(); close();}} keep={() => setConfirming(false)} />
      ) : (
        <div className="issue-comment-form-footer">
          {!user?.anonymous && !comment?.internal && <CommentAudience options={audiences} selected={audience} choose={chooseAudience} onlyPublic={onlyPublic} />}
          <div className="issue-actions">
            <button className="btn primary" type="submit" disabled={task.busy || cannotSave}>
              {t(comment ? 'issues.save' : 'issues.comment')}
            </button>
            <button className="btn" type="button" onClick={cancel}>{t('issues.cancel')}</button>
          </div>
        </div>
      )}
    </form>
  );
}

function Comment({issue, comment, refresh, media, mediaName, audiences, audienceError}: {
  issue: Issue; comment: IssueComment; refresh: () => void;
  media: (id: string) => ViewMedia | undefined; mediaName: (id: string) => string | undefined;
  audiences:readonly CommentAudienceOption[]; audienceError?:string;
}) {
  const {t, date} = useText();
  const renderer = useFieldRenderer(issue.projectId, 'comment');
  const {user} = useSession();
  const [editing, setEditing] = useState(false);
  const remove = useTask();
  const pin = useTask();
  const editButton = useRef<HTMLButtonElement>(null);
  const focusOnClose = useRef(false);
  useLayoutEffect(() => {
    if (!editing && focusOnClose.current) {
      focusOnClose.current = false;
      editButton.current?.focus();
    }
  },[editing]);
  const demo = useDemoMode();
  const canPin = !demo && !comment.internal && issue.actions.includes('issue.edit') && issue.actions.includes('comment.pin');
  const canReact = !demo && !comment.internal && issue.actions.includes('comment.react');
  const audienceLabel = useCommentAudienceLabel(audiences);
  const path = issuePath(issue.key) + '/comments/' + encodeURIComponent(comment.id);
  const editable = issue.actions.includes('comment.edit.any') ||
    (user?.id === comment.authorId && issue.actions.includes('comment.edit.own'));
  const closeEditor = () => {
    focusOnClose.current = true; setEditing(false);
  };
  return (
    <article className="issue-activity-item issue-comment" data-pinned={comment.pinned || undefined}>
      <Avatar name={comment.externalAuthor?.name ?? comment.author.name} />
      <div>
        <header className="issue-activity-meta">
          <strong>{comment.externalAuthor?.name ?? comment.author.name}</strong>
          {comment.internal && <span>{t('issues.internalComment')}</span>}
          {comment.externalAuthor && <span>{t(comment.externalAuthor.userId ? 'peer-sync.peerAuthor' : 'peer-sync.externalAuthor')}</span>}
          <RegionalTimestamp value={comment.createdAt} />
          {comment.editedAt && <span title={date(comment.editedAt)}>{t('issues.edited')}</span>}
          {comment.pinned && <span className="issue-comment-badge issue-comment-pin"><Icon name="bookmark" />{t('issues.comment.pinned')}</span>}
          {comment.visibility.type !== 'public' && <span className="issue-comment-badge"><Icon name="lock" />{audienceLabel(comment.visibility)}</span>}
        </header>
        {editing && editable
          ? <CommentEditor issue={issue} path={path} comment={comment} afterSave={() => {closeEditor(); refresh();}}
            reload={refresh} cancel={closeEditor} media={media} mediaName={mediaName} audiences={audiences} audienceError={audienceError} />
          : <><IssueText renderer={renderer} text={comment.body} document={comment.bodyDocument} mentions={comment.mentions} media={media} />
           <IssueLinkPreviews text={comment.body}/></>}
        {!editing && <>
          <CommentReactions comment={comment} path={path} canReact={canReact} refresh={refresh}>
            {(canPin || editable) && <>
              {canPin && <button type="button" className="text-btn issue-comment-action"
                aria-label={t(comment.pinned ? 'issues.comment.unpinAction' : 'issues.comment.pinAction')}
                aria-disabled={pin.busy} onClick={() => {
                  if (!pin.busy) void pin.run(async () => {
                    await command(path+'/pin',comment.pinned ? 'DELETE' : 'PUT');
                    refresh();
                  });
                }}><Icon name="bookmark" />{t(comment.pinned ? 'issues.comment.unpin' : 'issues.comment.pin')}</button>}
              {editable && <>
                <button ref={editButton} type="button" className="text-btn issue-comment-action" onClick={() => setEditing(true)}>
                  {t('issues.edit')}
                </button>
                <button type="button" className="text-btn issue-comment-action issue-danger" disabled={remove.busy} onClick={() => {
                  void remove.run(async () => {await command(path, 'DELETE'); refresh();});
                }}>{t('issues.delete')}</button>
              </>}
            </>}
          </CommentReactions>
          <Notice error={pin.error ?? remove.error} />
        </>}
      </div>
    </article>
  );
}
