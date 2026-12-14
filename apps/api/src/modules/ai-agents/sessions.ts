import {aiJobLanguage} from '@taskcup/shared';
import {Inject, Injectable} from '@nestjs/common';
import type {Actor, AgentMessage, AgentSession, AgentSessionInput, AgentSessionPage, AgentSessionState, AiJob,
  AgentSessionSummary, AgentSessionUpdate} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {commentAudienceCte,commentAudienceSql,commentProjectKeys} from '../../core/comment-audience';
import {currentQueuedActor, queueCredential, queuedActorSnapshotSql, type QueuedCredential} from '../../core/queued-actor';
import {admittedAccount} from '../../core/selectable-people';
import {AiJobs, aiContextChanged, type AiConnection} from '../ai';
import type {AutomationActionContext} from '../automation';
import {IssueActivity} from '../issues';
import {enqueueMailNotice} from '../mail';
import {SecretStore} from '../secrets';
import {agentQuestionNotice} from './notices';
import type {NamedSecrets} from './named-secrets';
import {AgentProfiles, agentChanged, agentMissing, requireAgentCredential} from './profiles';
import {hiddenValue, type ScanWait} from './secret-scan';
import {SecretCheckBusy} from './secret-scanner';

const effectiveState = "CASE WHEN a.deleted_at IS NOT NULL AND s.state IN ('queued','running','waiting') THEN 'cancelled' ELSE s.state END";
const columns = `s.id,a.project_id AS "projectId",i.id AS "issueId",p.key || '-' || i.number AS "issueKey",
  i.title AS "issueTitle",a.id AS "agentId",a.name AS "agentName",${effectiveState} AS state,
  s.version,s.updated_at AS "updatedAt",s.error`;
const joins = `FROM ai_agent_sessions s JOIN ai_agent_profiles a ON a.id=s.agent_id
  JOIN projects p ON p.id=a.project_id JOIN issues i ON i.id=s.issue_id AND i.project_id=p.id`;
const sessionSecret = (id: string) => ({namespace: 'ai-agents.session', reference: id});
const message = (role: AgentMessage['role'], text: string) => ({role, text, createdAt: new Date().toISOString()});
const savedWaitMs = 1000;
const active = ['queued', 'running', 'waiting'] as const;
const transitions = {
  claim: {from: ['queued'], to: 'running'},
  ask: {from: ['running'], to: 'waiting'},
  reply: {from: ['waiting'], to: 'queued'},
  complete: {from: ['running'], to: 'succeeded'},
  fail: {from: ['running'], to: 'failed'},
  cancel: {from: active, to: 'cancelled'},
} as const satisfies Record<AgentSessionUpdate['operation'], {from: readonly AgentSessionState[]; to: AgentSessionState}>;

type SessionRow = Omit<AgentSessionSummary, 'updatedAt'|'error'> & {updatedAt: Date;error:AiJob['error']};
type Candidate = SessionRow & {
  ownerId: string; ownerCredential: QueuedCredential | null; currentAgent: boolean; archived: boolean;sourceCommentId:string|null;
  ruleId: string | null; ruleVersion: number | null; automationActorId: string | null;
};
type Origin = {credential: QueuedCredential} | {ruleId: string; ruleVersion: number; automationActorId: string;runId?:string};
type Invocation = {kind:'private'|'assignment'} | {kind:'mention'|'privateMention';commentId:string};
// Texts are sealed as they were written and hidden on the way out: a failed check never replaces them.
type Content = {messages: AgentMessage[]};
type Detail = {row: SessionRow; content: Content; secrets: NamedSecrets; instructions: string | undefined};
type RuntimeCandidate=Candidate & {
  accountId:string;jobId:string|null;invocation:Invocation['kind'];
  execution:'external'|'builtIn';assigneeId:string|null;automationRunId:string|null;deletedAgent:boolean;
};
const summary = ({id, projectId, issueId, issueKey, issueTitle, agentId, agentName, state, version, updatedAt,error}: SessionRow) => ({
  id, projectId, issueId, issueKey, issueTitle, agentId, agentName, state, version, updatedAt: updatedAt.toISOString(),
  ...(error && {error}),
});
const isExecutor = (actor: Actor) => Boolean(actor.token?.serviceAccount && !actor.token.pluginInstallationId && !actor.token.oauthClientId);

@Injectable()
export class AgentSessions {
  constructor(@Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(AgentProfiles) private readonly profiles: AgentProfiles,
    @Inject(SecretStore) private readonly secrets: SecretStore,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(AiJobs) private readonly ai:AiJobs) {}

  async start(actor: Actor, projectId: string, agentId: string, input: AgentSessionInput, signal?: AbortSignal): Promise<AgentSession> {
    if (actor.token?.serviceAccount) throw new ApiError(403, 'FORBIDDEN', 'An executor cannot request new work');
    const detail = await this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireAgentCredential(client, actor, projectId);
      const {session, content} = await this.create(tx, actor, projectId, agentId, input, {credential: queueCredential(actor)});
      return this.detail(client, session, content);
    });
    return this.presentSaved(detail, signal);
  }

  async startFromAutomation({tx, owner, actor, rule, projectId, issue,runId}: AutomationActionContext, agentId: string, prompt: string) {
    if (!projectId || !issue) throw new ApiError(422, 'AUTOMATION_TARGET', 'Assigning work to an agent requires an issue');
    if (!(await tx.client.query('SELECT FROM users WHERE id=$1 AND NOT service_account', [owner.id])).rowCount)
      throw new ApiError(422, 'AUTOMATION_TARGET', 'Agent sessions require a personal rule owner');
    if (!await this.access.can(actor, 'issue.view', {projectId, issueId: issue.id}, tx.client)) throw agentMissing();
    if (!await this.access.can(actor, 'ai-agents.start', {projectId}, tx.client, 'write'))
      throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    return this.create(tx, owner, projectId, agentId, {issueId: issue.id, prompt}, {
      ruleId: rule.id, ruleVersion: rule.version, automationActorId: actor.id,runId,
    });
  }

  async startFromIssue(tx:Transaction,owner:Actor,projectId:string,agentId:string,
    input:AgentSessionInput,invocation:Invocation) {
    if (owner.token?.serviceAccount || (!owner.sessionId && !owner.token)) return;
    await requireAgentCredential(tx.client,owner,projectId);
    return (await this.create(tx,owner,projectId,agentId,input,{credential:queueCredential(owner)},invocation)).session;
  }

  private async create(tx: Transaction, owner: Actor, projectId: string, agentId: string,
    {issueId, prompt,language}: AgentSessionInput, origin: Origin, invocation:Invocation={kind:'private'}) {
    const {client} = tx;
    await this.access.requireProject(owner, 'ai-agents.start', projectId, client, undefined, 'write');
    const scope = {projectId, issueId};
    if (!await this.access.can(owner, 'issue.view', scope, client)) throw agentMissing();
    const agent = await this.profiles.find(client, projectId, agentId, 'start');
    const {rows: [issue]} = await client.query<{key: string; title: string}>(`SELECT p.key || '-' || i.number AS key,i.title
      FROM issues i JOIN projects p ON p.id=i.project_id
      WHERE i.id=$1 AND i.project_id=$2 AND i.deleted_at IS NULL AND i.archived_at IS NULL FOR SHARE OF i`,
    [issueId, projectId]);
    if (!issue || !await this.access.can(owner, 'issue.view', scope, client)) throw agentMissing();
    const executor = await this.activeAccount(client, agent.accountId, true);
    if (!executor || !await this.access.can(executor, 'issue.view', scope, client)) throw agentMissing();
    const {rows: [row]} = await client.query<Pick<SessionRow, 'id' | 'version' | 'state' | 'updatedAt'>>(`
      INSERT INTO ai_agent_sessions(agent_id,issue_id,owner_id,agent_version,owner_credential,
        automation_rule_id,automation_rule_version,automation_actor_id,invocation,source_comment_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,state,version,updated_at AS "updatedAt"`,
    [agent.id, issueId, owner.id, agent.version, 'credential' in origin ? origin.credential : null,
      'ruleId' in origin ? origin.ruleId : null, 'ruleVersion' in origin ? origin.ruleVersion : null,
      'automationActorId' in origin ? origin.automationActorId : null,invocation.kind,'commentId' in invocation ? invocation.commentId : null]);
    const content: Content = {messages: [message('user', prompt)]};
    await this.secrets.put(client, sessionSecret(row!.id), JSON.stringify(content));
    const builtIn=agent.execution==='builtIn';
    if (builtIn) {
      const job=await this.ai.createAgentJob(tx,owner,{
        feature:'agent',sessionId:row!.id,version:row!.version,language:language ?? aiJobLanguage(owner.language),
      });
      await client.query('UPDATE ai_agent_sessions SET job_id=$2,automation_run_id=$3 WHERE id=$1',
        [row!.id,job.id,'runId' in origin ? origin.runId ?? null : null]);
    }
    if (invocation.kind!=='privateMention') tx.publish({type: 'ai-agents.session.started', payload: {projectId, issueId}});
    const session: SessionRow = {...row!, projectId, issueId, issueKey: issue.key, issueTitle: issue.title,
      agentId: agent.id, agentName: agent.name, error: null};
    return {builtIn, session, content};
  }

  async list(actor: Actor, page: AgentSessionPage, assignments: boolean, signal?: AbortSignal) {
    if (isExecutor(actor) !== assignments) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    const visible = this.access.visibleIssues(actor, !assignments);
    const values: unknown[] = [...visible.values];
    const account = '$' + values.push(actor.id);
    const state = '$' + values.push(page.state);
    const issue = page.issueId ? '$' + values.push(page.issueId) : null;
    const audience=commentAudienceCte(account,`SELECT DISTINCT a.project_id FROM ai_agent_sessions m
      JOIN ai_agent_profiles a ON a.id=m.agent_id WHERE m.owner_id=${account} AND m.source_comment_id IS NOT NULL
      ${issue ? 'AND m.issue_id='+issue : ''}`);
    const withClause = assignments ? this.assignmentScope(account) : 'WITH '+audience;
    const owner = assignments ? 's.id IN (SELECT id FROM eligible_assignments)' : `s.owner_id=${account}`;
    const {items, nextCursor} = await queryPage<SessionRow>(this.db, {
      sql: `SELECT ${columns} ${joins} WHERE ${owner} AND i.deleted_at IS NULL
        AND i.id IN (SELECT id FROM (${visible.sql}) visible)
        ${assignments ? 'AND i.archived_at IS NULL' : ''}
        ${assignments ? '' : `AND (s.source_comment_id IS NULL OR EXISTS (
          SELECT FROM issue_comments c WHERE c.id=s.source_comment_id AND c.issue_id=s.issue_id
            AND ${commentAudienceSql('c',commentProjectKeys('p.id'))}
        ))`}
        ${issue ? 'AND s.issue_id='+issue : ''}
        AND (${state}::text IS NULL OR ${assignments?'s.state':effectiveState}=${state})`,
      values, with: withClause, cursorContext: JSON.stringify([
        'agent-sessions',actor.id,assignments,page.state,...(page.issueId?[page.issueId]:[]),
      ]),
    }, page, {keys: [{column: 'updatedAt', direction: 'desc', nulls: 'last'}], id: {column: 'id', direction: 'desc'}});
    const sessions = items.map(summary);
    if (!assignments || !items[0]) return {items: sessions, nextCursor};
    const secrets = await this.profiles.namedSecrets(this.db.pool, items[0].agentId);
    const titles = await this.profiles.secretFilter(secrets, items[0].projectId, {signal}).redactAll(sessions.map(session => session.issueTitle));
    return {items: sessions.map((session, index) => ({...session, issueTitle: titles[index]!})), nextCursor};
  }

  private assignmentScope(account: string) {
    // Keep the participant check as a hashed subquery. With stale statistics,
    // a pulled-up semi-join can rescan the entire visible participant set per assignment.
    const participants = this.access.readableIssueParticipants(`
      SELECT issue_id,owner_id AS user_id FROM pending_assignments
      UNION SELECT issue_id,automation_actor_id FROM pending_assignments WHERE automation_actor_id IS NOT NULL`);
    const credential = queuedActorSnapshotSql({
      actorId: 'c.owner_id', projectId: 'c.project_id',
      tokenId: "(c.credential->>'tokenId')::uuid", sessionId: "(c.credential->>'sessionId')::uuid",
      delegated: "(c.credential->>'delegated')::boolean", installationId: 'NULL::uuid',
    });
    return `WITH pending_assignments AS MATERIALIZED (
      SELECT s.id,s.issue_id,s.owner_id,s.automation_actor_id,s.automation_rule_id,s.automation_rule_version,
        s.owner_credential AS credential,a.project_id
      FROM ai_agent_profiles a JOIN projects p ON p.id=a.project_id JOIN ai_agent_sessions s ON s.agent_id=a.id
      WHERE a.account_id=${account} AND a.deleted_at IS NULL AND a.enabled AND a.execution='external'
        AND a.version=s.agent_version AND NOT p.archived
        AND s.state IN ('queued','running','waiting')
    ), participants AS MATERIALIZED (${participants}), valid_credentials AS MATERIALIZED (
      SELECT c.owner_id,c.project_id,c.credential
      FROM (SELECT DISTINCT owner_id,project_id,credential FROM pending_assignments WHERE credential IS NOT NULL) c
      CROSS JOIN LATERAL (${credential}) live
      WHERE (c.credential->>'tokenId' IS NULL OR cardinality(live.scopes)>0)
        AND (c.credential->>'scopedProjects' IS NULL OR (c.credential->'scopedProjects') ? c.project_id::text)
    ), valid_rules AS MATERIALIZED (
      SELECT origin.automation_rule_id,origin.automation_rule_version,origin.owner_id,origin.automation_actor_id,origin.project_id
      FROM (SELECT DISTINCT automation_rule_id,automation_rule_version,owner_id,automation_actor_id,project_id
        FROM pending_assignments WHERE automation_rule_id IS NOT NULL) origin
      JOIN automation_rules rule ON rule.id=origin.automation_rule_id AND rule.version=origin.automation_rule_version
        AND rule.owner_id=origin.owner_id AND rule.actor_id=origin.automation_actor_id AND rule.enabled AND NOT rule.deleted
        AND (rule.project_ids IS NULL OR origin.project_id=ANY(rule.project_ids))
      JOIN users owner ON owner.id=origin.owner_id AND ${admittedAccount('owner')}
      JOIN users runner ON runner.id=origin.automation_actor_id AND ${admittedAccount('runner')}
    ), eligible_assignments AS (
      SELECT pending.id FROM pending_assignments pending
      WHERE ((pending.issue_id,pending.owner_id) IN (SELECT issue_id,user_id FROM participants)) IS TRUE
        AND ((pending.owner_id,pending.project_id,pending.credential) IN (SELECT * FROM valid_credentials)
          OR ((pending.automation_rule_id,pending.automation_rule_version,pending.owner_id,pending.automation_actor_id,pending.project_id)
                IN (SELECT * FROM valid_rules)
            AND (pending.issue_id,pending.automation_actor_id) IN (SELECT issue_id,user_id FROM participants)))
    ) `;
  }

  async read(actor: Actor, id: string, signal?: AbortSignal) {
    const detail = await this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const row = await this.target(client, actor, id, false);
      const executor = isExecutor(actor);
      if (executor && row.state === 'cancelled') throw agentMissing();
      await requireAgentCredential(client, actor, row.projectId);
      return this.detail(client, row, await this.content(client, row.id));
    });
    return this.present(detail, {signal});
  }

  async update(actor: Actor, id: string, input: AgentSessionUpdate, signal?: AbortSignal) {
    const executor = isExecutor(actor);
    const ownerOperation = input.operation === 'reply' || input.operation === 'cancel';
    const refused = executor && !ownerOperation && 'text' in input && await this.leaks(actor, id, input.text, signal);
    const detail = await this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      const row = await this.target(client, actor, id, true);
      if (executor === ownerOperation) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      if (row.version !== input.version) throw agentChanged();
      const {from, to}: {from: readonly AgentSessionState[]; to: AgentSessionState} = transitions[input.operation];
      if (!from.includes(row.state)) throw new ApiError(409, 'CONFLICT', 'This action is unavailable in the current state');
      if (input.operation === 'reply' && (!row.currentAgent || row.archived))
        throw new ApiError(409, 'CONFLICT', 'This agent is unavailable');
      const content = await this.content(client, row.id);
      if ('text' in input) {
        if (content.messages.length >= (input.operation === 'ask' ? 30 : 32))
          throw new ApiError(409, 'CONFLICT', 'The session has reached its message limit');
        if (refused) throw new ApiError(400, 'AI_INVALID_RESULT', 'The agent result is invalid');
        content.messages.push(message(executor ? 'agent' : 'user', input.text));
        await this.secrets.put(client, sessionSecret(row.id), JSON.stringify(content));
      }
      const {rows: [next]} = await client.query<Pick<SessionRow, 'version' | 'state' | 'updatedAt'>>(
        'UPDATE ai_agent_sessions SET state=$2,version=version+1,updated_at=clock_timestamp() WHERE id=$1 ' +
        'RETURNING state,version,updated_at AS "updatedAt"', [row.id, to]);
      if (input.operation === 'ask')
        await enqueueMailNotice(client, agentQuestionNotice, row.id + '/' + next!.version, row.ownerId);
      if (input.operation==='cancel') await this.wakeAutomation(client,row.id);
      return this.detail(client, {...row, ...next!}, content);
    });
    return this.presentSaved(detail, signal);
  }

  // Runs before the transaction that saves the text. The session is bound to a profile version and every change
  // of the secrets increments it, so the result holds as long as the session is still current.
  private async leaks(actor: Actor, id: string, text: string, signal?: AbortSignal) {
    const {row, secrets} = await this.db.transaction(async ({client}) => {
      const row = await this.target(client, actor, id, false);
      return {row, secrets: await this.profiles.namedSecrets(client, row.agentId)};
    });
    return this.profiles.secretFilter(secrets, row.projectId, {signal}).contains(text);
  }

  private async target(client: PoolClient, actor: Actor, id: string, writing: boolean) {
    const executor = isExecutor(actor);
    const {rows: [row]} = await client.query<Candidate>(`SELECT ${columns},s.owner_id AS "ownerId",s.automation_rule_id AS "ruleId",
      s.automation_rule_version AS "ruleVersion",s.automation_actor_id AS "automationActorId",
      s.owner_credential AS "ownerCredential",(a.enabled AND a.version=s.agent_version) AS "currentAgent",
      (p.archived OR i.archived_at IS NOT NULL) AS archived,s.source_comment_id AS "sourceCommentId" ${joins}
      WHERE s.id=$1 AND i.deleted_at IS NULL AND ${executor ? "a.account_id=$2 AND a.execution='external'" : 's.owner_id=$2'}
      ${writing ? 'AND a.deleted_at IS NULL FOR UPDATE OF s' : ''}`, [id, actor.id]);
    if (!row) throw agentMissing();
    const scope = {projectId: row.projectId, issueId: row.issueId};
    if (!await this.access.can(actor, 'issue.view', scope, client, 'read')) throw agentMissing();
    if (row.sourceCommentId && !await this.activity.canReadCommentDocuments(actor,row.issueId,[row.sourceCommentId],client)) throw agentMissing();
    if (writing) {
      await requireAgentCredential(client, actor, row.projectId);
      await this.access.lockProjectArchive(client, row.projectId);
    }
    let owner: Actor | null = null;
    if (executor) {
      if (!row.currentAgent || row.archived || (writing && await this.access.isProjectArchived(row.projectId, client)))
        throw agentMissing();
      owner = row.ownerCredential
        ? await currentQueuedActor(client, row.ownerId, row.projectId, row.ownerCredential)
        : await this.automationOwner(client, row, scope, writing);
      if (!owner || !await this.access.can(owner, 'issue.view', scope, client, 'read')) throw agentMissing();
      if (writing && row.ownerCredential) {
        try {
          await requireAgentCredential(client, owner, row.projectId);
        } catch (error) {
          if (error instanceof ApiError && error.getStatus() === 401) throw agentMissing();
          throw error;
        }
      }
    }
    if (writing) {
      // Automation takes the rule lock before running actions that update issues.
      const current = await client.query(`SELECT FROM ai_agent_profiles a JOIN issues i ON i.project_id=a.project_id
        WHERE a.id=$1 AND a.deleted_at IS NULL AND i.id=$2 AND i.deleted_at IS NULL AND
          (NOT $3 OR (a.enabled AND a.version=(SELECT agent_version FROM ai_agent_sessions WHERE id=$4) AND i.archived_at IS NULL))
        FOR SHARE OF a,i`, [row.agentId, row.issueId, executor, row.id]);
      if (!current.rowCount || !await this.access.can(actor, 'issue.view', scope, client, 'read') ||
          (owner && !await this.access.can(owner, 'issue.view', scope, client, 'read'))) throw agentMissing();
    }
    return row;
  }

  private async automationOwner(client: AiConnection, row: Candidate, scope: {projectId: string; issueId: string}, writing: boolean) {
    if (!row.ruleId || !row.automationActorId) return null;
    const rule = await client.query(`SELECT FROM automation_rules
      WHERE id=$1 AND version=$2 AND owner_id=$3 AND actor_id=$4 AND enabled AND NOT deleted
        AND (project_ids IS NULL OR $5=ANY(project_ids)) ${writing ? 'FOR SHARE' : ''}`,
    [row.ruleId, row.ruleVersion, row.ownerId, row.automationActorId, row.projectId]);
    if (!rule.rowCount) return null;
    const actor = await this.activeAccount(client, row.automationActorId,false,writing);
    if (!actor || !await this.access.can(actor, 'issue.view', scope, client, 'read')) return null;
    return this.activeAccount(client, row.ownerId,false,writing);
  }

  private async activeAccount(client: AiConnection, id: string, serviceAccount = false,lock=false) {
    const {rows: [actor]} = await client.query<Actor>(`SELECT id,sysadmin,'' AS "sessionId",
      EXISTS (SELECT FROM policy_guests WHERE user_id=u.id) AS guest FROM users u
      WHERE id=$1 AND (NOT $2 OR u.service_account) AND ${admittedAccount('u')} ${lock?'FOR SHARE':''}`, [id, serviceAccount]);
    return actor ?? null;
  }

  async content(client: AiConnection, id: string): Promise<Content> {
    const value = await this.secrets.read(client, sessionSecret(id));
    if (!value) throw agentMissing();
    return JSON.parse(value) as Content;
  }

  async runtimeCandidate(client:AiConnection,id:string|undefined,jobId:string|undefined,lock=false) {
    const {rows:[row]}=await client.query<RuntimeCandidate>(`SELECT ${columns},s.state,s.owner_id AS "ownerId",
      s.automation_rule_id AS "ruleId",s.automation_rule_version AS "ruleVersion",s.automation_actor_id AS "automationActorId",
      s.owner_credential AS "ownerCredential",(a.enabled AND a.version=s.agent_version) AS "currentAgent",
      (p.archived OR i.archived_at IS NOT NULL) AS archived,a.execution,a.account_id AS "accountId",
      s.job_id AS "jobId",s.invocation,s.source_comment_id AS "sourceCommentId",i.assignee_id AS "assigneeId",
      s.automation_run_id AS "automationRunId",a.deleted_at IS NOT NULL AS "deletedAgent"
      ${joins} WHERE ${id?'s.id=$1':'s.job_id=$1'} AND i.deleted_at IS NULL ${lock?'FOR UPDATE OF s':''}`,[id??jobId]);
    return row;
  }

  async runtimeActors(client:AiConnection,row:RuntimeCandidate,writing=false,settled=false) {
    const expected=settled ? row.state==='succeeded' : ['queued','running'].includes(row.state);
    if (!expected || !row.currentAgent || row.archived || row.execution!=='builtIn')
      throw aiContextChanged();
    const scope={projectId:row.projectId,issueId:row.issueId};
    const owner=row.ownerCredential
      ? await currentQueuedActor(client,row.ownerId,row.projectId,row.ownerCredential)
      : await this.automationOwner(client,row,scope,writing);
    const executor=await this.activeAccount(client,row.accountId,true,writing);
    if (!owner || !executor || !await this.access.can(owner,'ai-agents.start',{projectId:row.projectId},client,'write') ||
      !await this.access.can(owner,'issue.view',scope,client,'read') || !await this.access.can(executor,'issue.view',scope,client,'read'))
      throw aiContextChanged();
    if (row.invocation==='assignment' && row.assigneeId!==row.accountId) throw aiContextChanged();
    if (row.sourceCommentId) {
      const source=await client.query(`SELECT FROM issue_comments WHERE id=$1 AND issue_id=$2
        AND ($3 OR visibility_kind='public') ${writing?'FOR SHARE':''}`,
      [row.sourceCommentId,row.issueId,row.invocation==='privateMention']);
      if (!source.rowCount || !await this.activity.canReadCommentDocuments(owner,row.issueId,[row.sourceCommentId],client) ||
          !await this.activity.canReadCommentDocuments(executor,row.issueId,[row.sourceCommentId],client)) throw aiContextChanged();
    }
    return {owner,executor};
  }

  async finishBuiltIn(client:AiConnection,row:RuntimeCandidate,answer:string|undefined,error:AiJob['error']) {
    if (answer !== undefined) {
      const content=await this.content(client,row.id);
      content.messages.push(message('agent',answer));
      await this.secrets.put(client,sessionSecret(row.id),JSON.stringify(content));
    }
    await client.query('UPDATE ai_agent_sessions SET state=$2,error=$3,version=version+1,updated_at=clock_timestamp() WHERE id=$1',
      [row.id,row.deletedAgent?'cancelled':answer===undefined?'failed':'succeeded',error]);
    await this.wakeAutomation(client,row.id);
  }

  async wakeAutomation(client:AiConnection,sessionId:string) {
    const {rowCount}=await client.query(`UPDATE automation_runs r SET ready_at=statement_timestamp()
      FROM ai_agent_sessions s WHERE s.id=$1 AND r.id=s.automation_run_id AND r.status='queued'
      AND r.ready_at='infinity' AND coalesce(r.checkpoint #>> '{agent,sessionId}',r.context #>> '{agentContinuation,sessionId}')=s.id::text`,[sessionId]);
    if (rowCount) wakeWorkOnCommit(client,'automation_runs');
  }

  async automationResponse(client:AiConnection,runId:string,sessionId:string,requester:Actor) {
    const row=await this.runtimeCandidate(client,sessionId,undefined);
    if (!row || row.automationRunId!==runId || row.ownerId!==requester.id || row.state!=='succeeded') return null;
    try {
      await this.runtimeActors(client,row,true,true);
      return (await this.content(client,sessionId)).messages.filter(message=>message.role==='agent').at(-1)?.text ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()<500) return null;
      throw error;
    }
  }

  private async detail(client: PoolClient, row: SessionRow, content: Content): Promise<Detail> {
    return {row, content, secrets: await this.profiles.namedSecrets(client, row.agentId),
      instructions: await this.profiles.instructions(client, row.agentId)};
  }

  // Runs after the transaction: a check must not hold a connection.
  private async present({row, content, secrets, instructions}: Detail, wait: ScanWait): Promise<AgentSession> {
    const [issueTitle, ...texts] = await this.profiles.secretFilter(secrets, row.projectId, wait)
      .redactAll([row.issueTitle, ...content.messages.map(item => item.text)]);
    const messages = content.messages.map((item, index) => ({...item, text: texts[index]!}));
    return {...summary(row), issueTitle: issueTitle!, messages, ...(instructions && {instructions})};
  }

  // The change is already saved: if its texts cannot be checked at once, this response hides them.
  private async presentSaved(detail: Detail, signal?: AbortSignal) {
    try {
      return await this.present(detail, {signal, waitMs: savedWaitMs});
    } catch (error) {
      if (!(error instanceof SecretCheckBusy)) throw error;
      const messages = detail.content.messages.map(item => ({...item, text: hiddenValue}));
      return {...summary(detail.row), issueTitle: hiddenValue, messages, ...(detail.instructions && {instructions: detail.instructions})};
    }
  }
}
