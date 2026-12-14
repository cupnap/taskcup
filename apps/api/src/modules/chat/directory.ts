import {Inject, Injectable} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import {localeSchema, type Actor, type AppLocale, type ChatInstallation, type ChatInstallationCreate, type ChatLink,
  type ChatLinkPreferences, type ChatProvider} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, tokenHash} from '../../core';
import {queryPage} from '../../core/pagination';
import {selectablePerson} from '../../core/selectable-people';
import {SecretStore} from '../secrets';

export type Connection = Pick<PoolClient,'query'>;
type Page = {limit:number;cursor?:string};
export type ChatInstallationRecord = ChatInstallation & {tenantId:string|null; clientId:string|null; botId:string|null; slackRevision:number};
export type ChatConversation = {id:string;installationId:string;externalId:string;externalUser:string|null;serviceUrl:string|null};
export type ChatOrigin = {installationId:string;externalId:string;externalUser:string;personal:boolean;name?:string;serviceUrl?:string;language?:AppLocale};
type SecretKind = 'client'|'signing'|'bot';
const ref = (id:string,kind:SecretKind) => ({namespace:'chat.'+kind,reference:id});
const summary = 'id,provider,name,app_id AS "appId",tenant_id IS NOT NULL AND disabled_at IS NULL AS connected,disabled_at IS NOT NULL AS disabled';
const linkColumns = 'l.id,i.provider,i.name AS "installationName",l.notifications,l.security_alerts AS "securityAlerts"';
const conversationColumns = 'id,installation_id AS "installationId",external_id AS "externalId",external_user AS "externalUser",service_url AS "serviceUrl"';
export const chatMissing = () => new ApiError(404,'NOT_FOUND','Resource not found');

@Injectable()
export class ChatDirectory {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore,
  ) {}

  installations(page:Page) {
    return queryPage<ChatInstallation>(this.db,{sql:'SELECT '+summary+' FROM chat_installations'},page,{keys:[{column:'name'}],id:{column:'id'}});
  }

  async installation(id:string, client:Connection=this.db.pool):Promise<ChatInstallationRecord> {
    const {rows:[row]} = await client.query<ChatInstallationRecord>(
      'SELECT '+summary+',tenant_id AS "tenantId",client_id AS "clientId",bot_id AS "botId",slack_revision AS "slackRevision" FROM chat_installations WHERE id=$1',[id],
    );
    if (!row) throw chatMissing();
    return row;
  }

  secret(id:string,kind:SecretKind,client:Connection=this.db.pool) {
    return this.secrets.read(client,ref(id,kind));
  }

  async create(input:ChatInstallationCreate) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const {rows:[row]}=await client.query<ChatInstallation>(`
        INSERT INTO chat_installations(provider,name,app_id,client_id,tenant_id)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING `+summary,
      [input.provider,input.name,input.provider==='teams'?input.appId.toLowerCase():input.appId,input.provider==='slack'?input.clientId:null,
        input.provider==='teams'?input.tenantId.toLowerCase():null]);
      if (!row) throw new ApiError(409,'CHAT_EXISTS','This chat application is already configured');
      await this.secrets.put(client,ref(row.id,'client'),input.clientSecret);
      if (input.provider==='slack') await this.secrets.put(client,ref(row.id,'signing'),input.signingSecret);
      tx.publish({type:'chat.installation.changed',payload:{id:row.id,operation:'create'}});
      return row;
    });
  }

  remove(id:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      if (!(await client.query('DELETE FROM chat_installations WHERE id=$1',[id])).rowCount) throw chatMissing();
      for (const kind of ['client','signing','bot'] as const) await this.secrets.remove(client,ref(id,kind));
      tx.publish({type:'chat.installation.changed',payload:{id,operation:'delete'}});
    });
  }

  startSlackOAuth(actor:Actor,id:string) {
    return this.db.transaction(async ({client})=>{
      const app=await this.installation(id,client);
      if (app.provider!=='slack') throw chatMissing();
      const state=randomBytes(24).toString('base64url');
      await client.query(`INSERT INTO chat_oauth_states(state_hash,installation_id,user_id,session_id)
        VALUES($1,$2,$3,$4)`,[tokenHash(state),id,actor.id,actor.sessionId]);
      return {app,state};
    });
  }

  async consumeSlackOAuth(actor:Actor,id:string,state:string) {
    const accepted=await this.db.pool.query(`DELETE FROM chat_oauth_states
      WHERE state_hash=$1 AND installation_id=$2 AND user_id=$3 AND session_id=$4 AND expires_at>statement_timestamp()`,
    [tokenHash(state),id,actor.id,actor.sessionId]);
    if (!accepted.rowCount) throw chatMissing();
  }

  connectSlack(app:ChatInstallationRecord,tenantId:string,botId:string,token:string) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const result=await client.query(`UPDATE chat_installations SET tenant_id=$2,bot_id=$3,
        disabled_at=NULL,connected_at=clock_timestamp(),slack_revision=slack_revision+1
        WHERE id=$1 AND provider='slack' AND slack_revision=$4 AND (tenant_id IS NULL OR tenant_id=$2)`,
      [app.id,tenantId,botId,app.slackRevision]);
      if (!result.rowCount) throw chatMissing();
      await this.secrets.put(client,ref(app.id,'bot'),token);
      tx.publish({type:'chat.installation.changed',payload:{id:app.id,operation:'connect'}});
    });
  }

  slackBotToken(app:ChatInstallationRecord) {
    return this.db.transaction(async ({client})=>{
      const current=await client.query(`SELECT 1 FROM chat_installations
        WHERE id=$1 AND provider='slack' AND tenant_id IS NOT NULL AND disabled_at IS NULL
          AND slack_revision=$2 FOR SHARE`,[app.id,app.slackRevision]);
      return current.rowCount ? this.secret(app.id,'bot',client) : null;
    });
  }

  disconnectSlack(app:ChatInstallationRecord,eventId:string,occurredAt:number,revokedBots:string[]|null) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const current=await client.query(`SELECT 1 FROM chat_installations WHERE id=$1 AND provider='slack'
        AND tenant_id=$2 AND ($3::text[] IS NULL OR bot_id=ANY($3))
        AND (connected_at IS NULL OR date_trunc('second',connected_at)<=to_timestamp($4)) FOR UPDATE`,
      [app.id,app.tenantId,revokedBots,occurredAt]);
      if (!current.rowCount) return undefined;
      const accepted=await client.query(`INSERT INTO chat_inbound_receipts(installation_id,delivery_id)
        VALUES($1,$2) ON CONFLICT DO NOTHING`,[app.id,'lifecycle:'+eventId]);
      if (!accepted.rowCount) return undefined;
      const {rows:[changed]}=await client.query<{revision:number}>(`
        UPDATE chat_installations SET disabled_at=clock_timestamp(),slack_revision=slack_revision+1
        WHERE id=$1 AND disabled_at IS NULL RETURNING slack_revision AS revision`,[app.id]);
      if (!changed) return undefined;
      await this.secrets.remove(client,ref(app.id,'bot'));
      await client.query('DELETE FROM chat_oauth_states WHERE installation_id=$1',[app.id]);
      await client.query('DELETE FROM chat_link_proofs WHERE installation_id=$1',[app.id]);
      await client.query(`WITH cancelled AS (
        UPDATE chat_deliveries d SET state='cancelled',lease=NULL,available_at=clock_timestamp()
        FROM chat_conversations c WHERE c.id=d.conversation_id AND c.installation_id=$1
          AND d.state IN ('queued','retrying','running','sending')
        RETURNING d.id
      ) DELETE FROM integration_secrets s USING cancelled WHERE s.namespace='chat.message' AND s.reference=cancelled.id::text`,[app.id]);
      await client.query(`UPDATE chat_slack_unfurls SET state='skipped',payload='{}'::jsonb
        WHERE installation_id=$1 AND state='queued'`,[app.id]);
      tx.publish({type:'chat.installation.changed',payload:{id:app.id,operation:'disconnect'}});
      return changed.revision;
    });
  }

  async actor(id:string,client:Connection=this.db.pool,lock=false,allowService=false):Promise<Actor|null> {
    const {rows:[user]}=await client.query<Omit<Actor,'sessionId'>>(
      `SELECT u.id,u.sysadmin,localization_user_language(coalesce(u.language_preference,u.language),u.language_inherited) AS language,EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
        FROM users u WHERE u.id=$1 AND ${selectablePerson('u')} AND ($2 OR NOT u.service_account) ${lock?'FOR SHARE OF u':''}`,[id,allowService]);
    return user ? {...user,sessionId:''} : null;
  }

  async linkedActor(origin:Pick<ChatOrigin,'installationId'|'externalUser'>,client:Connection=this.db.pool,lock=false) {
    const {rows:[row]}=await client.query<{id:string}>(`SELECT user_id AS id FROM chat_links
      WHERE installation_id=$1 AND external_user=$2 ${lock?'FOR SHARE':''}`,[origin.installationId,origin.externalUser]);
    return row ? this.actor(row.id,client,lock) : null;
  }

  async siteLanguage(client:Connection=this.db.pool) {
    const {rows:[row]}=await client.query<{language:string}>('SELECT localization_site_language() AS language');
    const parsed=localeSchema.safeParse(row?.language);
    return parsed.success ? parsed.data : 'en';
  }

  async language(origin:ChatOrigin,client:Connection=this.db.pool,actor?:Actor|null):Promise<AppLocale> {
    const linked=actor===undefined ? await this.linkedActor(origin,client) : actor;
    return linked?.language ?? origin.language ?? await this.siteLanguage(client);
  }

  async conversation(id:string,client:Connection=this.db.pool) {
    const {rows:[row]}=await client.query<ChatConversation>(
      'SELECT '+conversationColumns+' FROM chat_conversations WHERE id=$1',[id]);
    if (!row) throw chatMissing();
    return row;
  }

  async observe(origin:ChatOrigin,client:Connection) {
    const externalUser=origin.personal?origin.externalUser:null;
    const name=origin.name?.trim().slice(0,120)||origin.externalId.slice(0,120);
    const {rows:[row]}=await client.query<ChatConversation>(`
      INSERT INTO chat_conversations(installation_id,external_id,name,external_user,service_url)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(installation_id,external_id) DO UPDATE SET name=excluded.name,service_url=excluded.service_url
      WHERE chat_conversations.external_user IS NOT DISTINCT FROM excluded.external_user
      RETURNING `+conversationColumns,[origin.installationId,origin.externalId,name,externalUser,origin.serviceUrl??null]);
    if (!row) throw chatMissing();
    return row;
  }

  async issueLinkProof(origin:ChatOrigin,client:Connection) {
    if (!origin.personal) throw chatMissing();
    const conversation=await this.observe(origin,client);
    const code=randomBytes(24).toString('base64url');
    await client.query(`INSERT INTO chat_link_proofs(code_hash,installation_id,conversation_id,external_user)
      VALUES($1,$2,$3,$4) ON CONFLICT(installation_id,external_user) DO UPDATE SET code_hash=excluded.code_hash,
      conversation_id=excluded.conversation_id,expires_at=excluded.expires_at`,
    [tokenHash(code),origin.installationId,conversation.id,origin.externalUser]);
    return code;
  }

  links(actor:Actor,page:Page) {
    return queryPage<ChatLink>(this.db,{
      sql:'SELECT '+linkColumns+' FROM chat_links l JOIN chat_installations i ON i.id=l.installation_id WHERE l.user_id=$1',
      values:[actor.id],
    },page,{keys:[{column:'installationName'}],id:{column:'id'}});
  }

  link(actor:Actor,code:string) {
    return this.db.transaction(async ({client})=>{
      if (!await this.actor(actor.id,client) || !await this.access.can(actor,'chat.link',{},client)) throw chatMissing();
      const {rows:[proof]}=await client.query<{installation_id:string;conversation_id:string;external_user:string}>(`
        DELETE FROM chat_link_proofs WHERE code_hash=$1 AND expires_at>statement_timestamp()
        RETURNING installation_id,conversation_id,external_user`,[tokenHash(code)]);
      if (!proof) throw chatMissing();
      const {rows:[link]}=await client.query<ChatLink>(`WITH l AS (
          INSERT INTO chat_links(installation_id,conversation_id,external_user,user_id)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *
        ) SELECT `+linkColumns+' FROM l JOIN chat_installations i ON i.id=l.installation_id',
      [proof.installation_id,proof.conversation_id,proof.external_user,actor.id]);
      return link;
    }).then(link=>{
      if (!link) throw chatMissing();
      return link;
    });
  }

  updateLink(actor:Actor,id:string,input:ChatLinkPreferences) {
    return this.db.transaction(async ({client})=>{
      const {rows:[link]}=await client.query<ChatLink>(`WITH l AS (
        UPDATE chat_links SET notifications=$3,security_alerts=$4,
          notifications_at=CASE WHEN notifications<>$3 THEN statement_timestamp() ELSE notifications_at END,
          security_alerts_at=CASE WHEN security_alerts<>$4 THEN statement_timestamp() ELSE security_alerts_at END
        WHERE id=$1 AND user_id=$2 RETURNING *
      ) SELECT `+linkColumns+' FROM l JOIN chat_installations i ON i.id=l.installation_id',
      [id,actor.id,input.notifications,input.securityAlerts]);
      if (!link) throw chatMissing();
      return link;
    });
  }

  removeLink(actor:Actor,id:string) {
    return this.db.transaction(async ({client})=>{
      if (!(await client.query('DELETE FROM chat_links WHERE id=$1 AND user_id=$2',[id,actor.id])).rowCount) throw chatMissing();
    });
  }
}

export function acceptsTenant(app:ChatInstallationRecord,provider:ChatProvider,tenantId:string) {
  return app.provider===provider && app.tenantId!==null && app.tenantId===tenantId;
}
