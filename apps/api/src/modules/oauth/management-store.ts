import {isDeepStrictEqual} from 'node:util';
import {Inject,Injectable} from '@nestjs/common';
import {isIP} from 'node:net';
import type {PoolClient} from 'pg';
import {oauthApiScopes,searchPageSchema,type Actor,tokenScopeSchema} from '@taskcup/shared';
import {AccessService,ApiError,Database,parse,tokenHash,type Transaction} from '../../core';
import {lockRegistrationPolicy,trustsDestination} from '../../core/mcp-registration';
import {appendAudit} from '../../core/audit';
import {byName,queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {accountSessionProof,securityPolicy} from '../sessions';
import {requireTokenVerification} from '../mail';
import {credential,issuer} from './store';
import type {ClientDocument} from './client-documents';
import {adminPatch,createClient,patchClient,policy,type ClientInfo,type ClientInput} from './management-schemas';

const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const forbidden = () => new ApiError(403,'FORBIDDEN','Permission denied');
const invalid = () => new ApiError(400,'INVALID_INPUT','Invalid OAuth client configuration');
const absent = () => new ApiError(401,'UNAUTHENTICATED','Sign in required');
const appView = `SELECT c.id,c.owner_id AS "ownerId",owner.name AS "ownerName",c.name,c.redirect_uris AS "redirectUris",c.client_uri AS "clientUri",c.metadata_url AS "metadataUrl",
  c.scopes,c.auth_method AS "authMethod",c.secret_hash IS NOT NULL AS "secretConfigured",c.service_account_id AS "serviceAccountId",
  c.dynamic_registration AS "dynamicRegistration",c.distributed,c.approved,c.enabled,c.created_at AS "createdAt",coalesce(m.issued_tokens,0)::float8 AS "issuedTokens",m.last_issued_at AS "lastIssuedAt",
  (SELECT count(*)::float8 FROM oauth_grants g WHERE g.client_id=c.id AND g.revoked_at IS NULL) AS grants
  FROM oauth_clients c LEFT JOIN users owner ON owner.id=c.owner_id LEFT JOIN oauth_client_usage m ON m.client_id=c.id`;
const policyColumns = 'approval_required AS "approvalRequired",allowed_domains AS "allowedDomains"';

async function getClient(client:PoolClient,id:string,owner?:string,lock=false) {
  const {rows:[row]} = await client.query<ClientInfo>(appView+` WHERE c.id=$1 AND ($2::uuid IS NULL OR c.owner_id=$2)`+
    (lock?' FOR UPDATE OF c':''),[id,owner ?? null]);
  if (!row) throw missing();
  return row;
}
function changed(tx:Transaction,clientId:string) {
  tx.publish({type:'oauth.client.changed',payload:{clientId}});
}

// Consent refers to the reviewed redirect destinations, permissions and identity of the application.
// The order of addresses and scopes carries no meaning.
type ClientContent={name:string;redirectUris:string[];scopes:string[]};
function sameContent(a:ClientContent,b:ClientContent) {
  return isDeepStrictEqual([a.name,new Set(a.redirectUris),new Set(a.scopes)],[b.name,new Set(b.redirectUris),new Set(b.scopes)]);
}

async function withdraw(tx:Transaction,clientId:string) {
  await tx.client.query('UPDATE oauth_grants SET revoked_at=statement_timestamp() WHERE client_id=$1 AND revoked_at IS NULL',[clientId]);
}

@Injectable()
export class OAuthManagement {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  clients(input:unknown,owner?:string) {
    const page = parse(searchPageSchema,input);
    return queryPage<ClientInfo>(this.db,{sql:appView+` WHERE ($1::uuid IS NULL OR c.owner_id=$1)
      AND ($2::text IS NULL OR strpos(lower(c.name),lower($2))>0)`,values:[owner ?? null,page.q ?? null]},page,byName);
  }

  grants(input:unknown,user?:string) {
    const page = parse(searchPageSchema,input);
    return queryPage(this.db,{sql:`SELECT g.id,c.name,g.user_id AS "userId",u.name AS "userName",g.client_id AS "clientId",
      g.scopes,coalesce(g.resource,$3) AS resource,g.created_at AS "createdAt" FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id
      WHERE g.revoked_at IS NULL AND ($1::uuid IS NULL OR g.user_id=$1)
        AND ($2::text IS NULL OR strpos(lower(c.name),lower($2))>0 OR strpos(lower(u.name),lower($2))>0
          OR strpos(lower(coalesce(g.resource,$3)),lower($2))>0)`,
      values:[user ?? null,page.q ?? null,issuer()]},page,{keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}});
  }

  private async verify(client:PoolClient,actor:Actor,admin=false) {
    await securityPolicy(client,true);
    if (!await accountSessionProof(client,actor)) throw absent();
    if (admin) {
      if (!await this.access.can(actor,'oauth.manage',{},client)) throw forbidden();
      await this.access.requireAdminVerification(actor,{client});
    }
  }

  private async validate(client:PoolClient,input:ClientInput,documentUrl?:string) {
    const {redirectUris,scopes,clientUri,serviceAccountId} = input;
    if (serviceAccountId) {
      if (redirectUris.length || input.authMethod==='none' || input.distributed ||
        scopes.some(s=>!tokenScopeSchema.safeParse(s).success || s==='system:admin')) throw invalid();
      if (!(await client.query(`SELECT FROM users u WHERE u.id=$1 AND u.active AND u.service_account
        AND NOT EXISTS(SELECT FROM plugin_installations p WHERE p.account_id=u.id) FOR SHARE OF u`,[serviceAccountId])).rowCount)
        throw missing();
    } else if (!redirectUris.length) throw invalid();
    const domains = [...new Set([...redirectUris,...(clientUri?[clientUri]:[]),...(documentUrl?[documentUrl]:[])].map(raw=>new URL(raw).hostname))].sort();
    const {rows:[rule]} = await client.query<{allowed:boolean}>(`SELECT cardinality(allowed_domains)=0 OR
      (cardinality($1::text[])>0 AND $1 <@ allowed_domains) AS allowed FROM oauth_policy FOR SHARE`,[domains]);
    if (!rule?.allowed) throw new ApiError(400,'OAUTH_DOMAIN_DENIED','Client domain is outside the allowed list');
    return domains;
  }

  create(actor:Actor,body:unknown,initialToken=false) {
    const input = parse(createClient,body);
    return this.db.transaction(async tx=>{
      const {client}=tx;
      if (initialToken) {
        if (!actor.token || actor.token.serviceAccount || actor.token.pluginInstallationId || input.serviceAccountId) throw forbidden();
        // A delegated access token cannot become an initial registration credential.
        if (!(await client.query('SELECT FROM api_tokens WHERE id=$1 AND owner_id=$2',[actor.token.id,actor.id])).rowCount) throw forbidden();
        await requireLiveMutationToken(client,actor);
        await this.registrationBudget(client,actor.id,null);
      } else {
        await this.verify(client,actor,!!input.serviceAccountId);
        if (input.serviceAccountId) await requireTokenVerification(client,actor);
      }
      return this.insertClient(tx,input,actor.id,initialToken);
    });
  }

  private async registrationBudget(client:PoolClient,actorId:string|null,ip:string|null) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.oauth.dcr-quota',0))");
    // Each pool has 100 daily slots. Personal registrations retain their own capacity
    // even when every anonymous slot is occupied. The ledger outlives client deletions.
    const address = ip && isIP(ip) ? ip : null;
    await client.query("DELETE FROM oauth_registration_ledger WHERE at<=statement_timestamp()-interval '24 hours'");
    const {rows:[budget]}=await client.query<{available:boolean}>(`SELECT count(*)<200
      AND count(*) FILTER (WHERE (actor_id IS NULL)=($1::uuid IS NULL))<100
      AND count(*) FILTER (WHERE actor_id=$1 OR ($1 IS NULL AND actor_id IS NULL AND
        mcp_registration_network(ip) IS NOT DISTINCT FROM mcp_registration_network($2::inet)))<10 AS available
      FROM oauth_registration_ledger`,[actorId,address]);
    if (!budget?.available) throw new ApiError(429,'RATE_LIMITED','Daily dynamic registration limit reached');
    await client.query('INSERT INTO oauth_registration_ledger(actor_id,ip) VALUES($1,$2)',[actorId,address]);
  }

  // Count anonymous attempts even when the RFC metadata is rejected. Commit the
  // reservation before parsing it, without letting one denied IP spend site quota.
  async admitRegistration(ip:string,kind:'dcr'|'cimd') {
    await this.db.transaction(async ({client})=>{
      const {rows}=await client.query<{subject:string;spent:number}>(`INSERT INTO mcp_budgets AS b(subject,spent,reset_at)
        SELECT subject,1,statement_timestamp()+interval '1 minute'
        FROM (VALUES ($2||'/site'),($2||'/ip/'||encode(sha256(convert_to(
          coalesce(host(mcp_registration_network($1::inet)),'unknown'),'UTF8')),'hex'))) AS bucket(subject) ORDER BY subject
        ON CONFLICT(subject) DO UPDATE SET
          spent=CASE WHEN b.reset_at<=statement_timestamp() THEN 1 ELSE b.spent+1 END,
          reset_at=CASE WHEN b.reset_at<=statement_timestamp() THEN excluded.reset_at ELSE b.reset_at END
        RETURNING subject,spent`,[isIP(ip)?ip:null,kind]);
      if(rows.some(row=>row.spent>(row.subject===kind+'/site'?300:30)))
        throw new ApiError(429,'RATE_LIMITED','Registration request limit reached');
    });
  }

  registerAnonymous(input:ClientInput,source:{ip:string;userAgent:string}) {
    return this.db.transaction(async tx=>{
      const settings=await lockRegistrationPolicy(tx.client);
      if (!input.redirectUris.every(uri=>trustsDestination(uri,settings))) throw new ApiError(400,'DCR_REDIRECT_DENIED','Untrusted redirect URI');
      if (input.clientUri && !trustsDestination(input.clientUri,settings)) throw invalid();
      if (input.scopes.some(scope=>scope!=='offline_access' && !oauthApiScopes.some(allowed=>allowed===scope))) throw invalid();
      await this.registrationBudget(tx.client,null,source.ip);
      const app=await this.insertClient(tx,input,null,true);
      await appendAudit(tx.client,app,{action:'oauth.register',actorId:null,via:'system',credentialId:null,
        objectId:app.id,projectId:null,...source,details:{method:'POST',route:'/oauth/register'}});
      return app;
    });
  }

  // Create or update the client described by a document that the caller has already validated.
  saveDocument(url:string,input:ClientDocument,seconds:{refresh:number;valid:number},source:{ip:string;userAgent:string}) {
    return this.db.transaction(async tx=>{
      const {client}=tx;
      // Saving the MCP settings locks them before the clients.
      const settings=await lockRegistrationPolicy(client);
      const {rows:[old]}=await client.query<{id:string;approved:boolean;name:string;redirect_uris:string[];scopes:string[]}>(
        'SELECT id,approved,name,redirect_uris,scopes FROM oauth_clients WHERE metadata_url=$1 FOR UPDATE',[url]);
      if (![url,...input.redirectUris].every(uri=>trustsDestination(uri,settings))) throw new ApiError(400,'DCR_REDIRECT_DENIED','Untrusted redirect URI');
      const clientUri=input.clientUri && trustsDestination(input.clientUri,settings)?input.clientUri:null;
      const domains=await this.validate(client,{...input,clientUri:null,authMethod:'none',serviceAccountId:null,distributed:false},url);
      if (!old) {
        const {rows:[recent]}=await client.query<{full:boolean}>(`SELECT count(*)>=200 AS full FROM oauth_clients
          WHERE metadata_url IS NOT NULL AND created_at>statement_timestamp()-interval '24 hours'`);
        if (recent?.full) throw new ApiError(429,'RATE_LIMITED','Daily dynamic registration limit reached');
      }
      // The administrator approved a particular name, set of return addresses and scopes.
      const reviewed=!old || (sameContent({name:old.name,redirectUris:old.redirect_uris,scopes:old.scopes},input));
      const {rows:[row]}=await client.query<{id:string;inserted:boolean}>(`INSERT INTO oauth_clients AS c(owner_id,name,client_uri,redirect_uris,domains,scopes,
        auth_method,dynamic_registration,metadata_url,metadata_refresh_at,metadata_valid_until)
        VALUES(NULL,$1,$2,$3,$4,$5,'none',true,$6,statement_timestamp()+$7*interval '1 second',statement_timestamp()+$8*interval '1 second')
        ON CONFLICT(metadata_url) WHERE metadata_url IS NOT NULL DO UPDATE SET name=excluded.name,client_uri=excluded.client_uri,
          redirect_uris=excluded.redirect_uris,domains=excluded.domains,scopes=excluded.scopes,approved=c.approved AND $9,
          metadata_refresh_at=excluded.metadata_refresh_at,metadata_valid_until=excluded.metadata_valid_until
        RETURNING id,xmax=0 AS inserted`,[input.name,clientUri,input.redirectUris,domains,input.scopes,url,seconds.refresh,seconds.valid,reviewed]);
      const id=row!.id;
      if (!reviewed) await withdraw(tx,id);
      if (row!.inserted) await appendAudit(client,await getClient(client,id),{action:'oauth.register',actorId:null,via:'system',credentialId:null,
        objectId:id,projectId:null,...source,details:{method:'GET',route:'/oauth/authorize'}});
      if (row!.inserted || !reviewed) changed(tx,id);
    });
  }

  private async insertClient(tx:Transaction,input:ClientInput,ownerId:string|null,dynamic:boolean) {
    const {client}=tx;
    const domains = await this.validate(client,input);
    const secret = input.authMethod==='none'?undefined:credential('ocs');
    const {rows:[row]} = await client.query<{id:string}>(`INSERT INTO oauth_clients(owner_id,name,client_uri,redirect_uris,domains,scopes,
      auth_method,secret_hash,service_account_id,distributed,dynamic_registration) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [ownerId,input.name,input.clientUri,input.redirectUris,domains,input.scopes,input.authMethod,
        secret?tokenHash(secret):null,input.serviceAccountId,dynamic?false:input.distributed,dynamic]);
    changed(tx,row!.id);
    return {...await getClient(client,row!.id),...(secret && {secret})};
  }

  update(actor:Actor,id:string,body:unknown) {
    const edit = parse(patchClient,body);
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const old = await getClient(client,id,actor.id,true);
      await this.verify(client,actor,!!old.serviceAccountId);
      if (old.dynamicRegistration && edit.distributed!==undefined && edit.distributed!==old.distributed) throw forbidden();
      const input = parse(createClient,{
        name:old.name,clientUri:old.clientUri,redirectUris:old.redirectUris,scopes:old.scopes,distributed:old.distributed,
        authMethod:old.authMethod,serviceAccountId:old.serviceAccountId,...edit,
      });
      const domains = await this.validate(client,input);
      const updated = await client.query(`UPDATE oauth_clients SET name=$2,client_uri=$3,redirect_uris=$4,scopes=$5,
        distributed=CASE WHEN dynamic_registration THEN false ELSE $6 END,domains=$7,approved=false WHERE id=$1 AND (name,client_uri,redirect_uris,scopes,distributed)
        IS DISTINCT FROM ($2,$3,$4,$5,$6)`,[id,input.name,input.clientUri,input.redirectUris,input.scopes,input.distributed,domains]);
      if (updated.rowCount) {
        await withdraw(tx,id);
        changed(tx,id);
      }
      return getClient(client,id);
    });
  }

  rotate(actor:Actor,id:string) {
    return this.db.transaction(async tx=>{
      const row = await getClient(tx.client,id,actor.id,true);
      await this.verify(tx.client,actor,!!row.serviceAccountId);
      if (row.authMethod==='none') throw new ApiError(409,'OAUTH_PUBLIC_CLIENT','Public clients do not have a client secret');
      if (row.serviceAccountId) await requireTokenVerification(tx.client,actor);
      const secret = credential('ocs');
      await tx.client.query('UPDATE oauth_clients SET secret_hash=$2 WHERE id=$1',[id,tokenHash(secret)]);
      changed(tx,id);
      return {...row,secret};
    });
  }

  remove(actor:Actor,id:string) {
    return this.db.transaction(async tx=>{
      const row = await getClient(tx.client,id,actor.id,true);
      await this.verify(tx.client,actor,!!row.serviceAccountId);
      await tx.client.query('DELETE FROM oauth_clients WHERE id=$1',[id]);
      changed(tx,id);
    });
  }

  revoke(actor:Actor,id:string,admin:boolean) {
    return this.db.transaction(async tx=>{
      await this.verify(tx.client,actor,admin);
      const {rows:[row]} = await tx.client.query<{clientId:string;userId:string}>(`UPDATE oauth_grants SET revoked_at=now()
        WHERE id=$1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR user_id=$2) RETURNING client_id AS "clientId",user_id AS "userId"`,
        [id,admin?null:actor.id]);
      if (!row) throw missing();
      tx.publish({type:'oauth.grant.changed',payload:row});
    });
  }

  async currentPolicy() {
    return (await this.db.pool.query('SELECT '+policyColumns+' FROM oauth_policy')).rows[0];
  }

  setPolicy(actor:Actor,body:unknown) {
    const input = parse(policy,body);
    return this.db.transaction(async tx=>{
      await this.verify(tx.client,actor,true);
      const {rows:[result]} = await tx.client.query(`UPDATE oauth_policy SET approval_required=$1,allowed_domains=$2
        RETURNING `+policyColumns,[input.approvalRequired,input.allowedDomains]);
      await tx.client.query(`UPDATE oauth_grants g SET revoked_at=now() FROM oauth_clients c,oauth_policy p
        WHERE g.client_id=c.id AND g.revoked_at IS NULL AND NOT oauth_client_allowed(c,p)`);
      tx.publish({type:'oauth.policy.changed',payload:{}});
      return result;
    });
  }

  revokeAccess(actor:Actor,id:string,expectedEnabled:boolean) {
    return this.db.transaction(async tx=>{
      await this.verify(tx.client,actor,true);
      const current=await getClient(tx.client,id,undefined,true);
      if (current.enabled!==expectedEnabled || !current.enabled)
        throw new ApiError(409,'OAUTH_CLIENT_CHANGED','The app changed. Reload and try again.');
      await tx.client.query('UPDATE oauth_clients SET enabled=false WHERE id=$1',[id]);
      await withdraw(tx,id);
      changed(tx,id);
      return getClient(tx.client,id);
    });
  }

  review(actor:Actor,id:string,body:unknown) {
    const input = parse(adminPatch,body);
    return this.db.transaction(async tx=>{
      await this.verify(tx.client,actor,true);
      const current=await getClient(tx.client,id,undefined,true);
      // A document can change between the list and the approval. Approve only what the administrator saw.
      if (input.approved && (input.expected || current.metadataUrl) && !(input.expected && sameContent(input.expected,current)))
        throw new ApiError(409,'OAUTH_CLIENT_CHANGED','The app changed. Reload and try again.');
      await tx.client.query(`UPDATE oauth_clients SET approved=coalesce($2,approved),enabled=coalesce($3,enabled),
        distributed=CASE WHEN owner_id IS NULL THEN false WHEN dynamic_registration THEN coalesce($2,approved) ELSE distributed END
        WHERE id=$1`,[id,input.approved,input.enabled]);
      if (input.enabled===false || input.approved===false) await withdraw(tx,id);
      changed(tx,id);
      return getClient(tx.client,id);
    });
  }
}
