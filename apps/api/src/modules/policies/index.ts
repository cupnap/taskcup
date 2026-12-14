import {Controller,Get,HttpCode,Inject,Injectable,Module,Put,Req} from '@nestjs/common';
import {accessPolicySettingsSchema,classificationSchema,classificationResultSchema,projectResultSchema,guestAssignmentSchema,idSchema,projectClassificationSchema,
  type Actor,policyBlockSchema,policyCoverageSchema,type AccessPolicySettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,parse,Public,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiParam,ApiResponse} from '../../core/api-schema';
import {enforceAuthenticationChange} from './authentication';
import {PolicyDirectory} from './directory';
import {revokeGuestAdminRoles} from './guest';
import './guest-backfill';
import {cleanupLegacyGuestAdmin} from '../../core/legacy-guest-admin';
import {auditContext} from '../../core/audit';
import {registeredPerson} from '../../core/selectable-people';
import {z} from 'zod';
import {compileNetworks,invalidateNetworkPolicy,ipAllowlistBypassed} from '../../core/data-policy';
import {clientAddress} from '../../core/client-address';

import {Projects,ProjectsModule} from '../projects';
import {registerQueryField} from '../query';

registerQueryField('classification',{kind:'string',expression:'p.classification',countPageMatches:true,compactRows:true,
  choices:['public','internal','confidential','restricted']});
const columns='version,anonymous,ip_allowlist AS "ipAllowlist",outgoing_domains AS "outgoingDomains",data_rules AS "dataRules",authentication_rules AS "authenticationRules"';
const missing=()=>new ApiError(404,'NOT_FOUND','Resource not found');

@Injectable()
class PolicySettings {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService){}
  async read() {
    return (await this.db.pool.query<AccessPolicySettings>('SELECT '+columns+' FROM policy_settings')).rows[0]!;
  }
  async save(input:AccessPolicySettings,address:string,actor:Actor) {
    const saved=await this.db.transaction(async ({client,publish})=>{
      // Federation and the SSO settings editor take this lock before changing policy inputs.
      await this.access.lockPermissionChanges(client);
      const refs=new Set(input.dataRules.flatMap(rule=>[...rule.projectIds,...rule.exceptProjectIds]));
      const groups=new Set(input.authenticationRules.flatMap(rule=>rule.groupId?[rule.groupId]:[]));
      await this.checkReferences(client,'projects',refs);
      await this.checkReferences(client,'permission_groups',groups);
      if (input.ipAllowlist.length && !compileNetworks(input.ipAllowlist)(address))
        throw new ApiError(409,'POLICIES_IP_LOCKOUT','Allow the current address before saving');
      const {rows:[previous]}=await client.query<{authChanged:boolean}>(
        'SELECT authentication_rules<>$1 AS "authChanged" FROM policy_settings WHERE version=$2 FOR UPDATE',
        [JSON.stringify(input.authenticationRules),input.version]);
      if (!previous) throw new ApiError(409,'CONFLICT','Policy settings have changed');
      const {rows:[row]}=await client.query<AccessPolicySettings>(`UPDATE policy_settings SET version=version+1,
        anonymous=$2,ip_allowlist=$3,outgoing_domains=$4,data_rules=$5,authentication_rules=$6
        WHERE version=$1 RETURNING ${columns}`,[input.version,input.anonymous,input.ipAllowlist,input.outgoingDomains,
          JSON.stringify(input.dataRules),JSON.stringify(input.authenticationRules)]);
      if (!row) throw new ApiError(409,'CONFLICT','Policy settings have changed');
      if (previous.authChanged) await enforceAuthenticationChange(client,actor);
      publish({type:'policies.settings.changed',payload:{version:row.version}});
      return row;
    });
    invalidateNetworkPolicy(this.db.pool,saved.version);
    return saved;
  }
  private async checkReferences(client:PoolClient,table:'projects'|'permission_groups',ids:Set<string>){
    if (!ids.size) return;
    const result=await client.query('SELECT id FROM '+table+' WHERE id=ANY($1::uuid[]) FOR KEY SHARE',[[...ids]]);
    if (result.rowCount!==ids.size) throw missing();
  }
  async coverage(project:string) {
    const {rows}=await this.db.pool.query<{operation:string}>(`SELECT op AS operation FROM unnest($2::text[]) op
      WHERE $1::uuid IN (SELECT policy_blocked_projects(op))`,[project,policyBlockSchema.options]);
    return {blocks:rows.map(row=>row.operation)};
  }
  async classification(project:string) {
    const {rows:[row]}=await this.db.pool.query('SELECT classification FROM projects WHERE id=$1',[project]);
    if (!row) throw missing();
    return {...row,levels:classificationSchema.options};
  }
  async classify(project:string,classification:string|null){
    return this.db.transaction(async ({client,publish})=>{
      await this.access.lockPermissionChanges(client);
      const {rows:[row]}=await client.query('UPDATE projects SET classification=$2 WHERE id=$1 RETURNING classification',[project,classification]);
      if (!row) throw missing();
      const audit=auditContext.getStore();
      if (audit) audit.projectId=project;
      publish({type:'policies.classification.changed',payload:{projectId:project}});
      return row;
    });
  }
  async guest(user:string){
    const {rows:[row]}=await this.db.pool.query(`SELECT g.project_id AS "projectId" FROM users u
      LEFT JOIN policy_guests g ON g.user_id=u.id WHERE u.id=$1 AND NOT u.service_account AND ${registeredPerson('u')}`,[user]);
    if (!row) throw missing();
    return row;
  }
  async assign(user:string,project:string|null){
    return this.db.transaction(async tx=>{
      const {client,publish}=tx;
      await this.access.lockPermissionChanges(client);
      const {rows:[account]}=await client.query(`SELECT sysadmin FROM users WHERE id=$1 AND NOT service_account AND ${registeredPerson('users')} FOR UPDATE`,[user]);
      if (!account) throw missing();
      await cleanupLegacyGuestAdmin(client,user);
      if (project) {
        if (account.sysadmin) throw new ApiError(409,'CONFLICT','An administrator cannot be a guest');
        const managed=await this.access.managedProjects(client,user);
        await this.checkReferences(client,'projects',new Set([project]));
        await revokeGuestAdminRoles(tx,user);
        await client.query(`INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)
          ON CONFLICT(user_id) DO UPDATE SET project_id=excluded.project_id`,[user,project]);
        await this.access.assertManagers(client,managed);
      } else await client.query('DELETE FROM policy_guests WHERE user_id=$1',[user]);
      publish({type:'policies.guest.changed',payload:{userId:user}});
      return {projectId:project};
    });
  }
}

@Controller()
class PolicyController {
  constructor(@Inject(PolicySettings) private readonly settings:PolicySettings,@Inject(Projects) private readonly projects:Projects){}
  @Get('policies/admission') @Public() @HttpCode(204)
  admission(){}
  @Get('projects/:projectId/policy-coverage') @Require('project.settings.view','projectId') @ApiResponse(policyCoverageSchema)
  coverage(@ApiParam('projectId',idSchema) id:string){return this.settings.coverage(id);}
  @Get('admin/policies/network-status') @Require('policies.manage') @ApiResponse(z.object({bypassed:z.boolean()}))
  networkStatus(){return {bypassed:ipAllowlistBypassed()};}
  @Get('admin/policies') @Require('policies.manage') @ApiResponse(accessPolicySettingsSchema)
  read(){return this.settings.read();}
  @Put('admin/policies') @Require('policies.manage') @ApiResponse(accessPolicySettingsSchema)
  async save(@ApiBody(accessPolicySettingsSchema) body:unknown,@Req() req:ActorRequest){
    return this.settings.save(parse(accessPolicySettingsSchema,body),await clientAddress(req),req.actor);
  }
  @Get('projects/:projectId/classification/context') @Require('issue.view','projectId')
  @ApiResponse(projectResultSchema.pick({id:true,key:true,name:true,archived:true,actions:true,readActions:true}))
  async classificationContext(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) id:string){
    const {key,name,archived,actions,readActions}=await this.projects.detail(req.actor,id,undefined,'issue.view');
    return {id,key,name,archived,actions,readActions};
  }
  @Get('projects/:projectId/classification') @Require('issue.view','projectId') @ApiResponse(classificationResultSchema)
  classification(@ApiParam('projectId',idSchema) id:string){return this.settings.classification(id);}
  @Put('projects/:projectId/classification') @Require('policies.manage') @UnscopedParams('projectId') @ApiResponse(projectClassificationSchema)
  classify(@ApiParam('projectId',idSchema) id:unknown,@ApiBody(projectClassificationSchema) body:unknown){
    return this.settings.classify(parse(idSchema,id),parse(projectClassificationSchema,body).classification);
  }
  @Get('admin/policies/guests/:id') @Require('policies.manage') @UnscopedParams('id') @ApiResponse(guestAssignmentSchema)
  guest(@ApiParam('id',idSchema) id:unknown){return this.settings.guest(parse(idSchema,id));}
  @Put('admin/policies/guests/:id') @Require('policies.manage') @UnscopedParams('id') @ApiResponse(guestAssignmentSchema)
  assign(@ApiParam('id',idSchema) id:unknown,@ApiBody(guestAssignmentSchema) body:unknown){
    return this.settings.assign(parse(idSchema,id),parse(guestAssignmentSchema,body).projectId);
  }
}
@Module({imports:[ProjectsModule],controllers:[PolicyController,PolicyDirectory],providers:[PolicySettings]})
export class PoliciesModule {}
export {PoliciesModule as featureModule};
