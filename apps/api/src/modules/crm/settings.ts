import {Inject,Injectable} from '@nestjs/common';
import {
  type Actor,type CrmConnection,type CrmConnectionInput,type CrmConnectionEdit,type CrmCredential,type CrmProvider,searchPageSchema,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,parse,type Transaction} from '../../core';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName,queryPage} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {requireLiveMutationToken} from '../../core/token-admission';
import {notifyIntegrationAdmins} from '../notifications';
import {SecretStore} from '../secrets';

export const crmManage='crm.manage';
export const missingCrm=()=>new ApiError(404,'NOT_FOUND','Resource not found');
export const crmKey=(id:string)=>({namespace:'crm.credentials',reference:id});
export const crmWebhookKey=(id:string)=>({namespace:'crm.webhook',reference:id});
export type CrmConnectionRow=CrmConnection & {projectId:string;deliveryRevision:number};
type Query=Pick<PoolClient,'query'>;
const fields=`c.id,c.name,c.provider,c.base_url AS "baseUrl",c.portal_id AS "portalId",c.enabled,c.version,
  c.actor_id AS "actorId",c.type_id AS "typeId",c.project_id AS "projectId",c.delivery_revision AS "deliveryRevision",
  c.status_map AS "statusMap",c.export_comments AS "exportComments",c.import_changes AS "importChanges",
  CASE WHEN c.authorization_required THEN 'required' ELSE 'configured' END AS authorization,
  EXISTS(SELECT FROM integration_secrets s WHERE s.reference=c.id::text AND s.namespace='crm.credentials') AS "credentialConfigured",
  EXISTS(SELECT FROM integration_secrets s WHERE s.reference=c.id::text AND s.namespace='crm.webhook') AS "webhookConfigured"`;

function response({projectId:_project,deliveryRevision:_revision,...row}:CrmConnectionRow):CrmConnection {return row;}
function stale() {return new ApiError(409,'CONFLICT','The CRM connection has changed. Reload it before editing.');}
function duplicate() {return new ApiError(409,'CRM_CONNECTION_EXISTS','A CRM connection already uses this name');}

function validateProvider(provider:CrmProvider,data:Pick<CrmConnection,'portalId'|'statusMap'>,credential?:CrmCredential) {
  const valid=(provider==='hubspot')===Boolean(data.portalId) &&
    (credential?.kind!=='oauth'||(provider==='hubspot')===Boolean(credential.refreshToken)) &&
    (credential?.kind!=='zendesk-token'||provider==='zendesk');
  if (!valid) throw new ApiError(400,'INVALID_INPUT','Check the provider, credentials and account settings');
  const values=Object.values(data.statusMap);
  if (new Set(values).size!==values.length) throw new ApiError(400,'INVALID_INPUT','Each remote status must map to one Taskcup category');
  if ((provider==='zendesk'&&values.some(value=>!['new','open','pending','hold','solved'].includes(value)))||
    ((provider==='hubspot'||provider==='servicenow')&&values.some(value=>!/^\d{1,19}$/.test(value))))
    throw new ApiError(400,'INVALID_INPUT','Check the provider status values');
}

@Injectable()
export class CrmSettings {
  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(SecretStore) private readonly secrets:SecretStore) {}

  async readAnyProject(client:Query,id:string) {
    const {rows:[row]}=await client.query<CrmConnectionRow>(
      `SELECT ${fields} FROM crm_connections c WHERE c.id=$1 AND c.deleted_at IS NULL FOR SHARE`,[id]);
    return row;
  }

  async read(client:Query,projectId:string,id:string,lock:''|'FOR SHARE'|'FOR UPDATE'='') {
    const {rows:[row]}=await client.query<CrmConnectionRow>(
      `SELECT ${fields} FROM crm_connections c WHERE c.project_id=$1 AND c.id=$2 AND c.deleted_at IS NULL ${lock}`,[projectId,id]);
    if (!row) throw missingCrm();
    return row;
  }

  async account(client:Query,actorId:string|null,lock=false):Promise<Actor> {
    const {rows:[account]}=await client.query<{id:string}>(`
      SELECT u.id FROM users u WHERE u.id=$1 AND u.service_account AND ${admittedAccount('u')}
      AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id)
      ${lock?'FOR SHARE OF u':''}`,[actorId]);
    if (!account) throw missingCrm();
    return {id:account.id,sessionId:'',sysadmin:false};
  }

  async authorize(tx:Transaction,actor:Actor,projectId:string) {
    await lockIssueConfiguration(tx.client);
    await lockProjectIssueConfiguration(tx.client,projectId);
    await this.access.lockPermissionChanges(tx.client,'shared');
    await this.access.requireProject(actor,crmManage,projectId,tx.client,undefined,'write');
  }

  private async configAccess(client:Query,projectId:string,data:Pick<CrmConnection,'actorId'|'typeId'>) {
    const service=await this.account(client,data.actorId,true);
    const assigned=await client.query('SELECT FROM users WHERE id=$1 AND service_account_in_project(id,$2)',[service.id,projectId]);
    if (!assigned.rowCount) throw missingCrm();
    if (!await this.access.can(service,'project.view',{projectId},client,'read')) throw missingCrm();
    const type=await client.query('SELECT FROM issue_types WHERE project_id=$1 AND id=$2 AND available AND NOT subtask',[projectId,data.typeId]);
    if (!type.rowCount) throw missingCrm();
    if (!await this.access.can(service,'issue.create',{projectId},client,'write'))
      throw new ApiError(400,'CRM_ACTOR_ACCESS','The service account must be able to create work items in this project');
  }

  async list(projectId:string,input:unknown) {
    const page=parse(searchPageSchema,input);
    const result=await queryPage<CrmConnectionRow>(this.db,{
      sql:`SELECT ${fields} FROM crm_connections c WHERE c.project_id=$1 AND c.deleted_at IS NULL
        AND ($2::text IS NULL OR strpos(lower(c.name),lower($2))>0)`,
      values:[projectId,page.q??null],cursorContext:`crm.connections:${projectId}:${page.q??''}`,
    },page,byName);
    return {...result,items:result.items.map(response)};
  }

  actors(projectId:string,input:unknown) {
    const page=parse(searchPageSchema,input);
    return queryPage<{id:string;name:string}>(this.db,{
      sql:`SELECT u.id,u.name FROM users u WHERE u.service_account AND ${admittedAccount('u')}
        AND service_account_in_project(u.id,$1)
        AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id)
        AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0)`,
      values:[projectId,page.q??null],cursorContext:`crm.actors:${projectId}:${page.q??''}`,
    },page,byName);
  }

  create(actor:Actor,projectId:string,input:CrmConnectionInput) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const portalId=input.portalId??null;
      validateProvider(input.provider,{...input,portalId},input.credential);
      await this.configAccess(client,projectId,input);
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[row]}=await client.query<{id:string}>(`
        INSERT INTO crm_connections(project_id,name,provider,base_url,portal_id,actor_id,type_id,status_map,export_comments,import_changes)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
      [projectId,input.name,input.provider,input.baseUrl,portalId,input.actorId,input.typeId,input.statusMap,input.exportComments,
        input.importChanges??false]);
      if (!row) throw duplicate();
      await this.secrets.put(client,crmKey(row.id),JSON.stringify(input.credential));
      if (input.webhookSecret) await this.secrets.put(client,crmWebhookKey(row.id),input.webhookSecret);
      tx.publish({type:'crm.connection.changed',payload:{projectId,connectionId:row.id,operation:'created'}});
      return response(await this.read(client,projectId,row.id));
    });
  }

  async edit(actor:Actor,projectId:string,id:string,input:CrmConnectionEdit) {
    try {
      return await this.db.transaction(async tx=>{
        await this.authorize(tx,actor,projectId);
        const {client}=tx;
        const before=await this.read(client,projectId,id,'FOR UPDATE');
        await requireLiveMutationToken(client,actor,projectId);
        if (before.version!==input.version||before.version===2147483647) throw stale();
        const state={...before,...input};
        validateProvider(state.provider,state,input.credential);
        if (state.enabled||input.actorId||input.typeId) await this.configAccess(client,projectId,state);
        const revision=Number(!!input.credential||state.actorId!==before.actorId||state.typeId!==before.typeId||
          state.enabled!==before.enabled||state.exportComments!==before.exportComments||state.importChanges!==before.importChanges||
          JSON.stringify(state.statusMap)!==JSON.stringify(before.statusMap));
        await client.query(`
          UPDATE crm_connections SET name=$2,actor_id=$3,type_id=$4,status_map=$5,export_comments=$6,enabled=$7,
            delivery_revision=delivery_revision+$8,version=version+1,import_changes=$9,
            authorization_required=authorization_required AND NOT $10::boolean WHERE id=$1`,
        [id,state.name,state.actorId,state.typeId,state.statusMap,state.exportComments,state.enabled,revision,state.importChanges,!!input.credential]);
        if (input.credential) await this.secrets.put(client,crmKey(id),JSON.stringify(input.credential));
        if (input.webhookSecret) await this.secrets.put(client,crmWebhookKey(id),input.webhookSecret);
        if (input.webhookSecret===null) await this.secrets.remove(client,crmWebhookKey(id));
        tx.publish({type:'crm.connection.changed',payload:{projectId,connectionId:id,operation:'updated'}});
        return response(await this.read(client,projectId,id));
      });
    } catch(error) {
      if (typeof error==='object'&&error!==null&&'code' in error&&error.code==='23505'&&
        'constraint' in error&&error.constraint==='crm_connections_name') throw duplicate();
      throw error;
    }
  }

  reportRevoked(connection:CrmConnectionRow) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      await this.access.lockPermissionChanges(client,'shared');
      const changed=await client.query(`
        UPDATE crm_connections SET authorization_required=true,version=version+1
        WHERE id=$1 AND project_id=$2 AND delivery_revision=$3 AND enabled AND NOT authorization_required`,
      [connection.id,connection.projectId,connection.deliveryRevision]);
      if (!changed.rowCount) return;
      await client.query(`
        INSERT INTO audit_entries(via,action,project_id,object_id,user_agent,method,route)
        VALUES('system','crm.manage',$1,$2,'other','SYNC','crm/authorization-required')`,
      [connection.projectId,connection.id]);
      tx.publish({type:'crm.connection.changed',payload:{
        projectId:connection.projectId,connectionId:connection.id,operation:'authorization-required',
      }});
      await notifyIntegrationAdmins(tx,this.access,connection.projectId,crmManage,'crm.authorization-required');
    });
  }

  remove(actor:Actor,projectId:string,id:string,version:number) {
    return this.db.transaction(async tx=>{
      await this.authorize(tx,actor,projectId);
      const {client}=tx;
      const before=await this.read(client,projectId,id,'FOR UPDATE');
      await requireLiveMutationToken(client,actor,projectId);
      if (before.version!==version) throw stale();
      await client.query('UPDATE crm_connections SET enabled=false,deleted_at=clock_timestamp() WHERE id=$1',[id]);
      await this.secrets.remove(client,crmKey(id));
      tx.publish({type:'crm.connection.changed',payload:{projectId,connectionId:id,operation:'deleted'}});
    });
  }
}
