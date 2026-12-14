import {Inject, Injectable} from '@nestjs/common';
import {agentInstructionLimit, type Actor, type AgentContextAction, type AgentProfile, type AgentProfileInput, type AgentProfileUpdate, type Page} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {outboundUrl, requireSavedDestination} from '../../core/outbound-policy';
import {requireLiveMutationToken} from '../../core/token-admission';
import {SecretStore} from '../secrets';
import {accountSessionProof} from '../sessions';
import {insertServiceAccount} from '../tokens';
import {adminMutationLock,revokeAccountAccess} from '../users';

import {
  AgentSecretFilter, invalidAgentSecret, legacyInstructionsRef, namedSecretsRef, readNamedSecrets, replaceNamedSecrets, writeNamedSecrets,
  type NamedSecrets,
} from './named-secrets';
import type {ScanWait} from './secret-scan';
import {SecretScanner} from './secret-scanner';

const columns = 'a.id,a.project_id AS "projectId",a.account_id AS "accountId",a.name,a.description,a.enabled,a.version,a.execution,a.instructions';
type StoredProfile = AgentProfile & {contextAction: AgentContextAction | null};
const metadata = ({current}: NamedSecrets) => Object.keys(current).map(name => ({name, configured: true as const}));
const complexInstructions = () =>
  invalidAgentSecret('The instructions are too complex to check for secret values. Shorten or simplify the text');
export const agentMissing = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');
export const agentChanged = () => new ApiError(409, 'CONFLICT', 'This record changed. Reload it and try again');

export async function requireAgentCredential(client: PoolClient, actor: Actor, projectId: string) {
  if (actor.token) return requireLiveMutationToken(client, actor, projectId);
  if (!await accountSessionProof(client, actor)) throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in required');
}

// Rows written by an earlier release have no declared fields.
const withFields = (action: AgentContextAction | null) => action && {...action, fields: action.fields ?? []};
// A manager can edit the profile without gaining the ability to send a saved credential to a new endpoint.
const sameAction = (next: AgentContextAction, current: AgentContextAction | null) =>
  next.bearerSecret === current?.bearerSecret && next.url === current.url;

@Injectable()
export class AgentProfiles {
  constructor(@Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(SecretStore) private readonly secrets: SecretStore,
    @Inject(SecretScanner) private readonly scanner: SecretScanner) {}

  async list(actor: Actor, projectId: string, page: {limit: number; cursor?: string; q?: string}): Promise<Page<AgentProfile>> {
    await this.access.requireProject(actor, 'ai-agents.browse', projectId, this.db.pool, undefined, 'read');
    const manager = await this.access.can(actor, 'ai-agents.manage', {projectId}, this.db.pool, 'read');
    return queryPage<AgentProfile>(this.db, {
      sql: `SELECT ${columns} FROM ai_agent_profiles a JOIN users u ON u.id=a.account_id
        WHERE a.project_id=$1 AND a.deleted_at IS NULL AND ($2 OR (a.enabled AND ${admittedAccount('u')}))
          AND ($3::text IS NULL OR strpos(lower(a.name),lower($3))>0)`,
      values: [projectId, manager, page.q],
      cursorContext: JSON.stringify(['agent-profiles', projectId, actor.id, manager, page.q]),
    }, page, byName);
  }

  async studio(actor: Actor, projectId: string, id: string) {
    return this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client, 'shared');
      await requireAgentCredential(client, actor, projectId);
      await this.access.requireProject(actor, 'ai-agents.browse', projectId, client, undefined, 'read');
      const manager = await this.access.can(actor, 'ai-agents.manage', {projectId}, client, 'read');
      const {contextAction, ...profile} = await this.find(client, projectId, id, manager ? 'read' : 'start');
      if (!manager) {
        const {rowCount} = await client.query(`SELECT FROM users u WHERE u.id=$1 AND ${admittedAccount('u')}`, [profile.accountId]);
        if (!rowCount) throw agentMissing();
        return profile;
      }
      return {...profile, contextAction, secrets: metadata(await this.namedSecrets(client, profile.id))};
    });
  }

  async create(actor: Actor, projectId: string, input: AgentProfileInput, signal?: AbortSignal) {
    await this.access.requireProject(actor, 'ai-agents.manage', projectId, this.db.pool, undefined, 'write');
    const execution = input.execution ?? 'external';
    const contextAction = input.contextAction ?? null;
    const {secrets, instructions} = await this.prepare(projectId, input, execution, contextAction, undefined, {current: {}, retired: []}, signal);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireAgentCredential(client, actor, projectId);
      await this.access.requireProject(actor, 'ai-agents.manage', projectId, client, undefined, 'write');
      const account = await insertServiceAccount(client, input.name);
      const {rows: [agent]} = await client.query<AgentProfile>(`INSERT INTO ai_agent_profiles AS a
        (project_id,account_id,name,description,enabled,execution,instructions,context_action)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ` + columns,
      [projectId, account.id, input.name, input.description, input.enabled, execution, instructions, contextAction]);
      await writeNamedSecrets(this.secrets, client, agent!.id, secrets);
      tx.publish({type: 'ai-agents.profile.changed', payload: {projectId, id: agent!.id, operation: 'create'}});
      return {...agent!, contextAction, secrets: metadata(secrets)};
    });
  }

  async update(actor: Actor, projectId: string, id: string, input: AgentProfileUpdate, signal?: AbortSignal) {
    await this.access.requireProject(actor, 'ai-agents.manage', projectId, this.db.pool, undefined, 'write');
    const before = await this.find(this.db.pool, projectId, id, 'read');
    if (before.version !== input.version) throw agentChanged();
    const execution = input.execution ?? before.execution;
    const contextAction = input.contextAction === undefined ? before.contextAction : input.contextAction;
    if (contextAction && !sameAction(contextAction, before.contextAction) &&
        !input.secrets?.some(item => typeof item !== 'string' && item.name === contextAction.bearerSecret && item.value !== undefined))
      throw invalidAgentSecret('Enter the secret value again to change the data source');
    // Every change of the profile or its secrets increments the version: the check under the lock covers this result.
    const {secrets, instructions} = await this.prepare(projectId, input, execution, contextAction, before.contextAction?.url,
      await this.namedSecrets(this.db.pool, before.id), signal);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireAgentCredential(client, actor, projectId);
      await this.access.requireProject(actor, 'ai-agents.manage', projectId, client, undefined, 'write');
      const old = await this.find(client, projectId, id, 'update');
      if (old.version !== input.version) throw agentChanged();
      const {rows: [agent]} = await client.query<AgentProfile>(`UPDATE ai_agent_profiles AS a
        SET name=$2,description=$3,enabled=$4,execution=$5,instructions=$6,context_action=$7,version=version+1
        WHERE id=$1 RETURNING ` + columns,
      [old.id, input.name, input.description, input.enabled, execution, instructions, contextAction]);
      if (old.name!==input.name) await client.query('UPDATE users SET name=$2 WHERE id=$1 AND service_account',[old.accountId,input.name]);
      if (input.secrets !== undefined) await writeNamedSecrets(this.secrets, client, old.id, secrets);
      tx.publish({type: 'ai-agents.profile.changed', payload: {projectId, id: old.id, operation: 'update'}});
      return {...agent!, contextAction, secrets: metadata(secrets)};
    });
  }

  async remove(actor: Actor,projectId:string,id:string,version:number) {
    await this.db.transaction(async tx=>{
      const {client}=tx;
      await client.query('SELECT pg_advisory_xact_lock($1)',[adminMutationLock]);
      await this.access.lockPermissionChanges(client);
      await requireAgentCredential(client,actor,projectId);
      await this.access.requireProject(actor,'ai-agents.manage',projectId,client,undefined,'write');
      const old=await this.find(client,projectId,id,'update');
      if (old.version!==version) throw agentChanged();
      const managed=await this.access.managedProjects(client,old.accountId);
      await client.query('UPDATE users SET active=false WHERE id=$1 AND service_account',[old.accountId]);
      await this.access.assertManagers(client,managed);
      await revokeAccountAccess(tx,old.accountId);
      await client.query(`UPDATE ai_agent_profiles SET enabled=false,deleted_at=statement_timestamp(),version=version+1,context_action=NULL
        WHERE id=$1`,[old.id]);
      await this.secrets.remove(client,namedSecretsRef(old.id));
      await this.secrets.remove(client,legacyInstructionsRef(old.id));
      tx.publish({type:'identity.account.changed',payload:{userId:old.accountId,operation:'state-updated'}});
      tx.publish({type:'ai-agents.profile.changed',payload:{projectId,id:old.id,operation:'delete'}});
      return {id:old.id};
    });
  }

  async find(client: Pick<PoolClient, 'query'>, projectId: string, id: string, mode: 'read' | 'start' | 'update') {
    const lock = mode === 'update' ? 'FOR UPDATE' : 'FOR SHARE';
    const {rows: [agent]} = await client.query<StoredProfile>(
      `SELECT ${columns},a.context_action AS "contextAction" FROM ai_agent_profiles a WHERE a.id=$1 AND a.project_id=$2 AND a.deleted_at IS NULL ${lock}`, [id, projectId],
    );
    if (!agent || (mode === 'start' && !agent.enabled)) throw agentMissing();
    return {...agent, contextAction: withFields(agent.contextAction)};
  }

  async instructions(client: Pick<PoolClient, 'query'>, id: string) {
    const {rows: [row]} = await client.query<{instructions: string}>(
      'SELECT instructions FROM ai_agent_profiles WHERE id=$1', [id]);
    return row?.instructions || undefined;
  }

  namedSecrets(client: Pick<PoolClient, 'query'>, id: string) {
    return readNamedSecrets(this.secrets, client, id);
  }

  secretFilter(secrets: NamedSecrets, owner: string, wait?: ScanWait) {
    return new AgentSecretFilter(secrets, request => this.scanner.scan(request, wait), owner);
  }

  // Runs before the transaction that saves the result: checks and name lookups must not hold a connection or locks.
  private async prepare(projectId: string, input: AgentProfileInput, execution: AgentProfile['execution'],
    action: AgentContextAction | null, savedUrl: string | undefined, known: NamedSecrets, signal?: AbortSignal) {
    const secrets = replaceNamedSecrets(known, input.secrets);
    const filter = this.secretFilter(secrets, projectId, {signal});
    const instructions = await filter.instructions(input.instructions);
    if (instructions === null) throw complexInstructions();
    if (instructions.length > agentInstructionLimit)
      throw invalidAgentSecret('The instructions are too long: every secret value in them becomes a reference. Shorten them');
    const paths = action?.fields.map(field => field.name + ' ' + field.path).join('\n') ?? '';
    const [encoded, name, description, url, fields] = await filter.containsEach(
      [instructions, input.name, input.description, action?.url ?? '', paths]);
    if (encoded === null) throw complexInstructions();
    if (encoded) throw invalidAgentSecret('Replace encoded secret values in the instructions with secret references');
    if (name === null || description === null)
      throw invalidAgentSecret('The agent name or description is too complex to check for secret values. Shorten or simplify the text');
    if (name || description) throw invalidAgentSecret('The agent name and description cannot contain secret values');
    if (action) {
      const value = Object.hasOwn(secrets.current, action.bearerSecret) ? secrets.current[action.bearerSecret] : undefined;
      if (execution !== 'builtIn') throw invalidAgentSecret('Only built-in agents can fetch data from a source');
      if (!value || !/^[\x21-\x7e]+$/.test(value))
        throw invalidAgentSecret('The authorization secret must exist and contain only printable ASCII characters');
      if (url === null || fields === null)
        throw invalidAgentSecret('The source URL or response fields are too complex to check for secret values. Shorten or simplify the text');
      if (url || fields) throw invalidAgentSecret('The source URL and response fields cannot contain secret values');
      // A source saved before its address was prohibited stays editable; the request itself is refused.
      if (action.url !== savedUrl) await requireSavedDestination(outboundUrl(action.url));
    }
    return {secrets, instructions};
  }
}
