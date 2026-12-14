import {constantText, localeSql} from '../../../core/issue-constant-text';
import type {AppLocale} from '@taskcup/shared';
import { Inject, Injectable } from '@nestjs/common';
import { type Actor, type MailHandlerInput, type MailHandlerLog, type MailHandlerOptions, type MailHandlerView, type Page } from '@taskcup/shared';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AccessService, ApiError, Database, wakeWorkOnCommit } from '../../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../../core/issue-configuration';
import { resolveOutboundSocket } from '../../../core/outbound-socket';
import { queryPage } from '../../../core/pagination';
import { activeComponentOptions, currentComponentDefault } from '../../components';
import { SecretStore } from '../../secrets';

type Connection = Pick<PoolClient, 'query'>;
type PageInput = {limit:number; cursor?:string};
type Option = {id:string; name:string};
type Component = MailHandlerOptions['components'][number] &
  ({kind:'native'} | {kind:'legacy'; fieldId:string; valueId:string});

export const imapReference = (id: string) => ({namespace: 'mail.imap', reference: id});
export const mailIncomingWork = 'mail.incoming';
const missingHandler = () => new ApiError(404, 'NOT_FOUND', 'Mail handler not found');
const defaultCheckInterval = 15;
const view = `h.id,h.project_id AS "projectId",h.host,h.port,h.username,h.address,h.folder,
  h.success_folder AS "successFolder",h.error_folder AS "errorFolder",h.interval_seconds AS "intervalSeconds",
  h.enabled,h.create_issue AS "createIssue",h.comment_on_reply AS "commentOnReply",
  h.issue_type_id AS "issueTypeId",h.component_id AS "componentId",h.unknown_sender AS "unknownSender",
  h.service_account_id AS "serviceAccountId",h.require_authentication AS "requireAuthentication",
  h.authserv_id AS "authservId",h.sender_limit_per_hour AS "senderLimitPerHour",
  EXISTS (SELECT 1 FROM integration_secrets s WHERE s.namespace='mail.imap' AND s.reference=h.id::text) AS "passwordConfigured"`;

function transportConflict(error: unknown): never {
  if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
    throw new ApiError(409, 'MAIL_MAILBOX_IN_USE', 'The mailbox folder has another handler');
  throw error;
}

export async function componentOptions(client: Connection, projectId: string, componentId?: string, typeId?: string | null) {
  const native: Component[] = (await activeComponentOptions(client, projectId, componentId))
    .map(component => ({...component, kind: 'native', fieldName: '', typeIds: []}));
  if (componentId && native.length) return native;
  const {rows} = await client.query<Omit<Extract<Component, {kind:'legacy'}>, 'kind'>>(
    `SELECT md5(d.id::text || ':' || choice.id::text)::uuid AS id,choice.name,choice.id AS "valueId",
       d.id AS "fieldId",d.name AS "fieldName",array_agg(t.id ORDER BY t.id) AS "typeIds"
     FROM issue_types t CROSS JOIN customfield_definitions d
     CROSS JOIN LATERAL jsonb_to_recordset(customfield_options(d,t.project_id,t.id))
       choice(id uuid,name text,disabled boolean)
     WHERE t.project_id=$1 AND t.available AND NOT t.subtask AND d.kind='select'
       AND customfield_visible(d,t.project_id,t.id) AND choice.disabled IS DISTINCT FROM true
       AND ($2::uuid IS NULL OR md5(d.id::text || ':' || choice.id::text)::uuid=$2)
       AND ($3::boolean OR CASE WHEN $4::uuid IS NULL THEN t.is_default ELSE t.id=$4 END)
     GROUP BY d.id,choice.id,choice.name
     ORDER BY lower(d.name),lower(choice.name),id`, [projectId, componentId ?? null, typeId === undefined, typeId ?? null],
  );
  return [...native, ...rows.map(component => ({...component, kind: 'legacy' as const}))];
}

@Injectable()
export class MailHandlers {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(SecretStore) private readonly store: SecretStore,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(projectId: string, page: PageInput) {
    return queryPage<MailHandlerView>(this.db, {sql: `SELECT ${view} FROM mail_inbox_handlers h WHERE h.project_id=$1`,
      values: [projectId]}, page, {keys: [], id: {column: 'id'}});
  }

  private async find(client: Connection, projectId: string, id: string, lock = false) {
    const {rows:[row]} = await client.query<MailHandlerView>(
      `SELECT ${view} FROM mail_inbox_handlers h WHERE h.project_id=$1 AND h.id=$2 ${lock ? 'FOR UPDATE OF h' : ''}`,
      [projectId, id],
    );
    if (!row) throw missingHandler();
    return row;
  }

  async options(projectId: string, locale?: AppLocale): Promise<MailHandlerOptions> {
    const {rows:types} = await this.db.pool.query<Option>(
      `SELECT t.id,${constantText('t', localeSql(locale), 'name', 'c')} AS name
       FROM issue_types t JOIN issue_type_catalogue c ON c.id=t.catalogue_id
       WHERE t.project_id=$1 AND t.available AND NOT t.subtask ORDER BY t.is_default DESC,t.position,t.id`, [projectId],
    );
    const components = (await componentOptions(this.db.pool, projectId)).map(({id, name, fieldName, typeIds}) =>
      ({id, name, fieldName, typeIds}));
    const {rows: accounts} = await this.db.pool.query<Option>('SELECT id,name FROM users WHERE active AND service_account ORDER BY lower(name),id');
    const serviceAccounts: Option[] = [];
    for (const account of accounts)
      if (await this.access.can({...account, sysadmin: false, sessionId: ''}, 'issue.create', {projectId})) serviceAccounts.push(account);
    return {types, components, serviceAccounts};
  }

  async save(actor: Actor, projectId: string, input: MailHandlerInput, existingId?: string) {
    const id = existingId ?? randomUUID();
    await resolveOutboundSocket(this.db.pool,input.host, input.port);
    return this.db.transaction(async ({client}) => {
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, projectId);
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'mail.manage', projectId, client);
      const old = existingId ? await this.find(client, projectId, id, true) : null;
      const password = imapReference(id);
      if (input.password) await this.store.put(client, password, input.password);
      else if (!old?.passwordConfigured || input.host !== old.host || input.username !== old.username)
        throw new ApiError(400, 'MAIL_PASSWORD_REQUIRED', 'Supply a password for this IMAP login');
      await this.validate(input, projectId, client);

      const {host, port, username, address, folder, successFolder, errorFolder, intervalSeconds, enabled, createIssue,
        commentOnReply, issueTypeId, componentId, unknownSender, serviceAccountId, requireAuthentication,
        authservId, senderLimitPerHour} = input;
      const values = [id, projectId, host, port, username, address, folder, successFolder, errorFolder, intervalSeconds, enabled,
        createIssue, commentOnReply, createIssue ? issueTypeId : null, createIssue ? componentId : null, unknownSender,
        unknownSender === 'serviceAccount' ? serviceAccountId : null, requireAuthentication, requireAuthentication ? authservId : null,
        senderLimitPerHour];
      if (!old) await client.query(
        `INSERT INTO mail_inbox_handlers(id,project_id,host,port,username,address,folder,success_folder,error_folder,interval_seconds,
         enabled,create_issue,comment_on_reply,issue_type_id,component_id,unknown_sender,service_account_id,require_authentication,authserv_id,sender_limit_per_hour)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`, values,
      );
      else {
        const changedMailbox = host !== old.host || port !== old.port || username !== old.username || folder !== old.folder;
        await client.query(
          `UPDATE mail_inbox_handlers SET host=$3,port=$4,username=$5,address=$6,folder=$7,success_folder=$8,
           error_folder=$9,interval_seconds=$10,enabled=$11,create_issue=$12,comment_on_reply=$13,issue_type_id=$14,
           component_id=$15,unknown_sender=$16,service_account_id=$17,require_authentication=$18,authserv_id=$19,
           sender_limit_per_hour=$20,inbox_version=CASE WHEN $21 THEN gen_random_uuid() ELSE inbox_version END,
           uid_validity=CASE WHEN $21 THEN NULL ELSE uid_validity END,
           acknowledged_uid=CASE WHEN $21 THEN 0 ELSE acknowledged_uid END,
           failures=0,next_poll_at=clock_timestamp(),next_check_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
           WHERE id=$1 AND project_id=$2`, [...values, changedMailbox],
        );
      }
      wakeWorkOnCommit(client,mailIncomingWork);
      return this.find(client, projectId, id);
    }).catch(transportConflict);
  }

  private async validate(input: MailHandlerInput, projectId: string, client: Connection) {
    if (input.createIssue) {
      const {rows:[type]} = await client.query<{id:string}>(
        `SELECT id FROM issue_types WHERE project_id=$1 AND available AND NOT subtask AND
         (CASE WHEN $2::uuid IS NULL THEN is_default ELSE id=$2 END)`, [projectId, input.issueTypeId],
      );
      if (!type) throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');
      if (input.componentId) {
        if (await currentComponentDefault(client, projectId, input.componentId) !== input.componentId)
          throw new ApiError(404, 'NOT_FOUND', 'Component not found');
        const [target] = await componentOptions(client, projectId, input.componentId, type.id);
        if (!target || (target.typeIds.length && !target.typeIds.includes(type.id)))
          throw new ApiError(404, 'NOT_FOUND', 'Component not found');
      }
    }
    if (input.unknownSender === 'serviceAccount' && input.serviceAccountId) {
      const {rows:[account]} = await client.query<{id:string}>(
        'SELECT id FROM users WHERE id=$1 AND service_account AND active FOR SHARE', [input.serviceAccountId],
      );
      if (!account || !(await this.access.can({...account, sysadmin: false, sessionId: ''}, 'issue.create', {projectId}, client)))
        throw new ApiError(404, 'NOT_FOUND', 'Service account not found');
    }
  }

  remove(actor: Actor, projectId: string, id: string) {
    return this.db.transaction(async ({client}) => {
      await this.access.requireProject(actor, 'mail.manage', projectId, client);
      await this.find(client, projectId, id, true);
      await client.query('DELETE FROM mail_inbox_handlers WHERE id=$1', [id]);
      await this.store.remove(client, imapReference(id));
      return {id};
    });
  }

  check(actor: Actor, projectId: string, id: string) {
    return this.db.transaction(async ({client}) => {
      await this.access.requireProject(actor, 'mail.manage', projectId, client);
      await this.find(client, projectId, id, true);
      const {rows:[check]} = await client.query<{id:string}>(
        `UPDATE mail_inbox_handlers SET check_id=coalesce(check_id,gen_random_uuid()),
         next_check_at=greatest(next_check_at,clock_timestamp()) WHERE id=$1 RETURNING check_id AS id`, [id],
      );
      wakeWorkOnCommit(client,mailIncomingWork);
      return {id: check!.id};
    });
  }

  async journal(actor: Actor, projectId: string, id: string, page: PageInput): Promise<Page<MailHandlerLog>> {
    await this.find(this.db.pool, projectId, id);
    const visible = this.access.visibleIssues(actor);
    return queryPage<MailHandlerLog>(this.db, {
      sql: `SELECT l.id,l.at,l.kind,l.status,l.code,i.id AS "issueId",l.sender_authenticated AS "senderAuthenticated"
        FROM mail_inbox_logs l LEFT JOIN (${visible.sql}) i ON i.id=l.issue_id
        WHERE l.handler_id=$${visible.values.length + 1}`,
      values: [...visible.values, id],
    }, page, {keys: [{column: 'at', direction: 'desc'}], id: {column: 'id', direction: 'desc'}});
  }

  async replyAddress(projectId: string) {
    const {rows:[row]} = await this.db.pool.query<{address:string}>(
      `SELECT address FROM mail_inbox_handlers h JOIN projects p ON p.id=h.project_id
       WHERE h.project_id=$1 AND h.enabled AND h.comment_on_reply AND NOT p.archived ORDER BY h.id LIMIT 1`, [projectId],
    );
    return row?.address;
  }
}

export { defaultCheckInterval };
