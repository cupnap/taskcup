import {Inject, Injectable} from '@nestjs/common';
import {isIP} from 'node:net';
import type {PoolClient} from 'pg';
import {
  accessRequestDecisionSchema, accessRequestMentionSchema, accessRequestMentionSearchSchema,
  accessRequestPageSchema, accessRequestResourceSchema, captchaRequestSchema, idSchema, inviteSchema, siteAccessRequestSchema,
  type AccessRequest, type Actor,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, type ActorRequest, type Transaction, parse, tokenHash} from '../../core';
import {clientAddress} from '../../core/client-address';
import {guestDirectoryFilter} from '../../core/guest-access';
import {byName, queryPage} from '../../core/pagination';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import {consumeLoginProof, issueLoginProof, loginProofBaseBits} from '../auth';
import {securityAttempt} from '../mail';
import {Roster} from '../members';
import {readSiteAccessRequestPolicy, requireLiveAccountActor} from '../users';
import {AccountLinks} from './links';

type Scope = {projectId:string; issueId?:string};
type DirectoryActor = Pick<Actor, 'id'|'sysadmin'|'guest'>;

const received = {status:'received'} as const;
const missing = () => new ApiError(404,'NOT_FOUND','Access request not found');
const denied = () => new ApiError(403,'FORBIDDEN','Access requests are unavailable for this account');
const siteDisabled = () => new ApiError(403,'FORBIDDEN','Site access requests are disabled');
const siteQueueLimit = 1000;

async function siteProofBinding(query: Pick<PoolClient,'query'>, req: ActorRequest, email: string) {
  const address = await clientAddress(req);
  const network = isIP(address) === 6
    ? (await query.query<{network:string}>('SELECT network(set_masklen($1::inet,64))::text AS network',[address])).rows[0]!.network
    : address;
  return {bucket:'site-access-request:'+tokenHash(email),address:'site-access-request:'+tokenHash(network)};
}

function scopeFrom(row: {projectId:string; issueId?:string|null}) {
  return {projectId:row.projectId,issueId:row.issueId ?? undefined};
}

async function invitationMode(client: PoolClient) {
  const {rows:[policy]} = await client.query<{mode:'administrators'|'approval'|'everyone'}>(
    'SELECT invitation_mode AS mode FROM directory_policy FOR SHARE');
  return policy!.mode;
}

async function findResource(client: PoolClient, target: 'project'|'issue', reference: string): Promise<Scope|undefined> {
  const uuid = idSchema.safeParse(reference).success;
  if (target === 'project') {
    const {rows:[project]} = await client.query<{projectId:string}>(
      `SELECT id AS "projectId" FROM projects WHERE ${uuid ? 'id' : 'key'}=$1 AND NOT archived`,[reference]);
    return project;
  }
  const [prefix, number] = reference.split('-');
  const {rows:[issue]} = await client.query<{projectId:string;issueId:string}>(`
    SELECT p.id AS "projectId",i.id AS "issueId" FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE ${uuid ? 'i.id=$1' : 'p.key=$1 AND i.number=$2'} AND i.deleted_at IS NULL AND NOT p.archived`,
    uuid ? [reference] : [prefix, Number(number)]);
  return issue;
}

async function requestBudget(client: PoolClient, bucket: string, limit = 20) {
  if (!await securityAttempt(client,'access-request:'+tokenHash(bucket),limit,3600))
    throw new ApiError(429,'RATE_LIMITED','Wait before submitting another access request');
}

async function queueAddress(
  tx: Transaction, kind: 'site'|'invitation', input: {email:string; name:string}, requester: string|null,
) {
  const {rows:[request]} = await tx.client.query<{id:string}>(`
    INSERT INTO access_requests(kind,name,email,requester_id) VALUES($1,$2,$3,$4)
    ON CONFLICT DO NOTHING RETURNING id`, [kind,input.name,input.email,requester]);
  if (request) tx.publish({type:'access-requests.submitted',payload:{ids:[request.id]}});
}

@Injectable()
export class AccessRequests {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(AccountLinks) private readonly links: AccountLinks,
    @Inject(Roster) private readonly roster: Roster,
  ) {}

  async availability(actor: Actor) {
    const available = !actor.guest && (await this.db.pool.query(
      "SELECT 1 FROM directory_policy WHERE invitation_mode<>'administrators'",
    )).rowCount === 1;
    return {available};
  }

  async invitation(actor: Actor, body: unknown) {
    const input = parse(inviteSchema,body);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      const requester = await requireLiveAccountActor(client,this.access,actor,'access-requests.submit');
      if (requester.guest) throw denied();
      const mode = await invitationMode(client);
      if (mode === 'administrators') throw denied();
      await requestBudget(client,'invitations:'+requester.id);
      if (mode === 'approval') await queueAddress(tx,'invitation',input,requester.id);
      else await this.links.emailInvite(tx,input,true);
      return received;
    });
  }

  siteAvailability() {
    return readSiteAccessRequestPolicy(this.db.pool);
  }

  async siteChallenge(req: ActorRequest, body: unknown) {
    const {email} = parse(captchaRequestSchema,body);
    if (!(await this.siteAvailability()).available) throw siteDisabled();
    return issueLoginProof(this.db,await siteProofBinding(this.db.pool,req,email));
  }

  async site(req: ActorRequest, body: unknown) {
    const {captcha,...input} = parse(siteAccessRequestSchema,body);
    const binding = await siteProofBinding(this.db.pool,req,input.email);
    const result = await this.db.transaction(async tx => {
      const {client} = tx;
      if (!(await readSiteAccessRequestPolicy(client,true)).available) return siteDisabled();
      if (!await securityAttempt(client,binding.address,30,3600))
        return new ApiError(429,'RATE_LIMITED','Wait before submitting another access request');
      if (!await consumeLoginProof(client,binding,loginProofBaseBits,captcha))
        return new ApiError(400,'CAPTCHA_REQUIRED','Complete the verification challenge');
      // The site queue is shared by all replicas and networks. A second admission
      // checks capacity after the first has committed its row.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('access-requests.site.queue',0))");
      const {rows:[pending]} = await client.query<{count:number}>(`SELECT count(*)::int AS count
        FROM access_requests WHERE project_id IS NULL AND status='pending' AND kind='site'`);
      if (pending!.count >= siteQueueLimit)
        return new ApiError(429,'RATE_LIMITED','The site access request queue is full');
      await queueAddress(tx,'site',input,null);
      return received;
    });
    if (result instanceof ApiError) throw result;
    return result;
  }

  async resource(actor: Actor, body: unknown) {
    const {target, reference} = parse(accessRequestResourceSchema,body);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      const requester = await requireLiveAccountActor(client,this.access,actor,'access-requests.submit');
      if (requester.guest) throw denied();
      await requestBudget(client,'resource:'+requester.id);
      const scope = await findResource(client,target,reference);
      const view = target === 'issue' ? 'issue.view' : 'project.view';
      if (scope && !(await this.access.can(requester,view,scope,client))) {
        const {rows:[request]} = await client.query<{id:string}>(`INSERT INTO access_requests(kind,requester_id,user_id,project_id,issue_id)
          VALUES($1,$2,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,[target,requester.id,scope.projectId,scope.issueId ?? null]);
        if (request) tx.publish({type:'access-requests.submitted',payload:{ids:[request.id]}});
      }
      return received;
    });
  }

  private async requireMention(actor: Actor, scope: Scope, client?: PoolClient) {
    if (actor.guest || !(await this.access.can(actor,'permission-directory.people.browse',{},client)) ||
      !(await this.access.can(actor,'issue.edit',scope,client) || await this.access.can(actor,'issue.comment',scope,client)))
      throw denied();
  }

  private async mentionCandidates(actor: Actor, scope: Required<Scope>, query?: PoolClient, ids?: string[]) {
    const people = await this.access.issuePeople(scope,query,ids);
    const who = '$'+(people.values.length+1);
    return {
      sql:`SELECT u.id,u.name FROM users u WHERE ${selectablePerson('u')} AND NOT u.service_account
        AND directory_product_allowed(u) AND ${guestDirectoryFilter(who,'u.id')}
        AND NOT EXISTS (SELECT FROM (${people.sql}) visible WHERE visible.id=u.id)`,
      values:[...people.values,actor.id],
    };
  }

  async searchMentions(actor: Actor, scope: Required<Scope>, input: unknown) {
    const {q,...page} = parse(accessRequestMentionSearchSchema,input);
    await this.requireMention(actor,scope);
    const people = await this.mentionCandidates(actor,scope);
    return queryPage<{id:string; name:string}>(this.db,{
      sql:`SELECT * FROM (${people.sql}) person WHERE strpos(lower(name),lower($${people.values.length+1}))>0`,
      values:[...people.values,q],
    },page,byName);
  }

  async mention(actor: Actor, scope: Required<Scope>, body: unknown) {
    const {userIds} = parse(accessRequestMentionSchema,body);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.requireProject(actor,'issue.view',scope.projectId,client,scope.issueId,'write');
      const requester = await requireLiveAccountActor(client,this.access,actor,'access-requests.submit');
      await this.requireMention(requester,scope,client);
      await requestBudget(client,'mention:'+requester.id);
      const people = await this.mentionCandidates(requester,scope,client,userIds);
      const personParam = '$'+(people.values.length+1);
      const projectParam = '$'+(people.values.length+2);
      const issueParam = '$'+(people.values.length+3);
      const idsParam = '$'+(people.values.length+4);
      const {rows: created} = await client.query<{id:string}>(`INSERT INTO access_requests(kind,requester_id,user_id,project_id,issue_id)
        SELECT 'mention',${personParam},p.id,${projectParam},${issueParam} FROM (${people.sql}) p
        WHERE p.id=ANY(${idsParam}::uuid[]) ON CONFLICT DO NOTHING RETURNING id`,
        [...people.values,requester.id,scope.projectId,scope.issueId,userIds]);
      if (created.length) tx.publish({type:'access-requests.submitted',payload:{ids:created.map(row=>row.id)}});
      return received;
    });
  }

  private select(actor: Actor, projectId?: string) {
    const base = `SELECT r.id,r.kind,r.status,r.user_id AS "userId",r.project_id AS "projectId",r.issue_id AS "issueId",
      coalesce(r.name,u.name) AS name,r.email,r.created_at AS "createdAt",r.decided_at AS "decidedAt",
      CASE WHEN r.issue_id IS NULL THEN p.key ELSE p.key||'-'||i.number END AS reference
      FROM access_requests r LEFT JOIN users u ON r.user_id=u.id AND ${registeredPerson('u')}
      LEFT JOIN projects p ON p.id=r.project_id LEFT JOIN issues i ON i.id=r.issue_id`;
    if (!projectId) return {sql:base+' WHERE r.project_id IS NULL',values:[]};
    const visible = this.access.visibleIssues(actor);
    const project = '$'+(visible.values.length+1);
    return {
      sql:base + ` WHERE r.project_id=${project} AND (
        r.issue_id IS NULL OR EXISTS (SELECT 1 FROM (${visible.sql}) visible WHERE visible.id=r.issue_id))`,
      values:[...visible.values,projectId],
    };
  }

  list(actor: Actor, input: unknown, projectId?: string) {
    const {status,...page} = parse(accessRequestPageSchema,input);
    const source = this.select(actor,projectId);
    const sql = status ? source.sql+` AND r.status=$${source.values.length+1}` : source.sql;
    return queryPage<AccessRequest>(this.db,{sql,values:status ? [...source.values,status] : source.values},page,{
      keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'},
    });
  }

  async decide(actor: Actor, id: string, body: unknown, projectId?: string) {
    parse(idSchema,id);
    const {decision} = parse(accessRequestDecisionSchema,body);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      if (projectId) await this.access.requireProject(actor,'project.members.manage',projectId,client);
      const reviewer = await requireLiveAccountActor(client,this.access,actor,
        projectId ? 'project.members.manage' : 'permission-directory.users.admin',{projectId});
      const lock = await client.query(`SELECT id FROM access_requests WHERE id=$1
        AND project_id IS NOT DISTINCT FROM $2::uuid FOR UPDATE`, [id,projectId ?? null]);
      if (!lock.rowCount) throw missing();
      const read = async () => {
        const source = this.select(reviewer,projectId);
        const {rows: [row]} = await client.query<AccessRequest>(
          `SELECT * FROM (${source.sql}) reviews WHERE id=$${source.values.length+1}`,[...source.values,id]);
        if (!row) throw missing();
        return row;
      };
      const current = await read();
      if (current.status === decision) return current;
      if (current.status !== 'pending') throw new ApiError(409,'CONFLICT','This access request has already been reviewed');

      if (decision === 'approved') {
        if (current.projectId && current.userId)
          await this.grant(reviewer,scopeFrom({projectId:current.projectId,issueId:current.issueId}),current.userId,client);
        else await this.admitSiteAccount(tx,id,current.email!,current.name!);
      }
      await client.query(`UPDATE access_requests SET status=$2,decided_at=clock_timestamp(),decision_by=$3 WHERE id=$1`,
        [id,decision,reviewer.id]);
      if (projectId) tx.publish({type:'access-requests.resolved',payload:{
        requestId:id,projectId,issueId:current.issueId ?? undefined,operation:decision,
      }});
      return read();
    });
  }

  private async admitSiteAccount(tx: Transaction, requestId: string, email: string, name: string) {
    const {client} = tx;
    const {rows:[existing]} = await client.query<{id:string; status:string; allowed:boolean; excluded:boolean}>(`
      SELECT u.id,u.status,directory_product_allowed(u) AS allowed,
        u.service_account OR NOT (${registeredPerson('u')}) AS excluded
      FROM users u WHERE u.email=$1 FOR UPDATE`,[email]);
    if (!existing || existing.status === 'invited') return this.links.emailInvite(tx,{email,name});
    if (existing.excluded || existing.status !== 'active')
      throw new ApiError(409,'CONFLICT','This account cannot be granted access');
    if (existing.allowed) return;
    await client.query('SELECT directory_add_default_groups($1)',[existing.id]);
    if (!(await client.query('SELECT 1 FROM users u WHERE u.id=$1 AND directory_product_allowed(u)',[existing.id])).rowCount)
      throw new ApiError(409,'CONFLICT','No default group provides Taskcup access');
    tx.publish({type:'access-requests.site-admitted',payload:{requestId,userId:existing.id}});
  }

  private async grant(reviewer: Actor, scope: Scope, userId: string, client: PoolClient) {
    const {rows:[user]} = await client.query<DirectoryActor>(`SELECT u.id,u.sysadmin,
      EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
      FROM users u WHERE u.id=$1 AND ${selectablePerson('u')} AND NOT u.service_account
        AND directory_product_allowed(u) FOR SHARE`,[userId]);
    if (!user || user.guest) throw new ApiError(409,'CONFLICT','This account cannot be granted access');
    const recipient = {...user,sessionId:''};
    const canView = () => this.access.can(recipient,scope.issueId ? 'issue.view' : 'project.view',scope,client);
    if (!(await canView())) await this.roster.upsert(reviewer,scope.projectId,userId,'viewer',true);
    if (!(await canView()))
      throw new ApiError(409,'CONFLICT','The project permission scheme or issue security level still prevents access');
  }
}
