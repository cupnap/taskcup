import type {IncomingMessage} from 'node:http';
import {BlockList,isIP} from 'node:net';
import type {PoolClient} from 'pg';
import {idSchema,type Actor} from '@taskcup/shared';
import type {AccessService} from './access';
import {clientAddress,normalizeAddress} from './client-address';
import {ApiError} from './errors';

type Connection=Pick<PoolClient,'query'>;
export const ipAllowlistBypassed = () => process.env.IP_ALLOWLIST_BYPASS === '1' && process.uptime() < 15 * 60;

export function compileNetworks(cidrs: string[]) {
  const v4 = new BlockList();
  const v6 = new BlockList();
  for (const cidr of cidrs) {
    const [raw, mask, extra] = cidr.split('/');
    const family = isIP(raw!);
    if (!family || raw!.includes('%') || extra !== undefined || (mask !== undefined && !/^\d{1,3}$/.test(mask)))
      throw Error('Invalid IP network');
    const bits = mask === undefined ? (family === 4 ? 32 : 128) : Number(mask);
    const normalized = normalizeAddress(raw!);
    if (family === 4) v4.addSubnet(normalized, bits, 'ipv4');
    else if (isIP(normalized) === 4 && bits >= 96) v4.addSubnet(normalized, bits - 96, 'ipv4');
    else v6.addSubnet(raw!, bits, 'ipv6');
  }
  return (address: string) => isIP(address) === 4 ? v4.check(address, 'ipv4')
    : isIP(address) === 6 && v6.check(address, 'ipv6');
}

type Snapshot = {version: number; allowed?: ReturnType<typeof compileNetworks>};
type Entry = {snapshot?: Snapshot; expires: number; loading?: Promise<void>};
const networks = new WeakMap<Connection, Entry>();

export function invalidateNetworkPolicy(db: Connection, version: number) {
  const entry = networks.get(db);
  if (entry && (entry.snapshot?.version ?? 0) < version) networks.delete(db);
}

async function loadNetworks(db: Connection, entry: Entry) {
  // One snapshot ensures the version and the compiled networks always describe the same policy.
  const {rows: [row]} = await db.query<{version:number; ip_allowlist:string[]}>(
    'SELECT version,ip_allowlist FROM policy_settings WHERE singleton');
  if (!row) throw Error('Missing network policy');
  if (row.version !== entry.snapshot?.version)
    entry.snapshot = {version:row.version, allowed:row.ip_allowlist.length ? compileNetworks(row.ip_allowlist) : undefined};
  entry.expires = performance.now() + 5000;
}

export async function networkAllowed(db:Connection,request:IncomingMessage): Promise<boolean> {
  if (ipAllowlistBypassed()) return true;
  let entry = networks.get(db);
  if (!entry) {
    entry = {expires:0};
    networks.set(db, entry);
  }
  if (entry.expires <= performance.now()) {
    entry.loading ??= loadNetworks(db, entry).finally(() => { delete entry.loading; });
    await entry.loading;
    // An invalidation may arrive while the old version is being read.
    if (networks.get(db) !== entry) return networkAllowed(db,request);
  }
  const check = entry.snapshot!.allowed;
  return !check || check(await clientAddress(request));
}

export async function statusNetworkAdmission(db: Connection, request: IncomingMessage) {
  let deadline: NodeJS.Timeout | undefined;
  try {
    const allowed = await Promise.race([
      networkAllowed(db,request),
      new Promise<never>((_,reject) => { deadline = setTimeout(() => reject(Error('Network policy timed out')),800); }),
    ]);
    return {allowed,policyUnavailable:false};
  } catch {
    const address = await clientAddress(request);
    const last = networks.get(db)?.snapshot;
    if (last) return {allowed:!last.allowed || last.allowed(address),policyUnavailable:true};
    const trusted = (process.env.STATUS_TRUSTED_NETWORKS ?? '').split(',').map(cidr=>cidr.trim()).filter(Boolean);
    let allowed = address==='127.0.0.1' || address==='::1';
    try { allowed ||= compileNetworks(trusted)(address); } catch { /* An invalid fallback list grants no access. */ }
    return {allowed:allowed ? true : undefined,policyUnavailable:true};
  } finally { clearTimeout(deadline); }
}

// For project-scoped tools, check the network edge, project permission and current data policy.
export async function requireMcpProject(db:Connection,access:AccessService,request:IncomingMessage,actor:Actor,id:string){
  if (!await networkAllowed(db,request)) throw new ApiError(403,'FORBIDDEN','Network access denied');
  const projectId=idSchema.parse(id);
  await access.requireProject(actor,'project.view',projectId,db,undefined,'read');
  const {rowCount}=await db.query("SELECT FROM policy_blocked_projects('mcp') project WHERE project=$1",[projectId]);
  if (rowCount) throw new ApiError(404,'NOT_FOUND','Resource not found');
}

// Apply the same visibility constraints during MCP requests and deferred work.
export async function restrictMcpActor(conn:Connection,actor:Actor):Promise<Actor>{
  const token=actor.token!;
  const {rows:[row]}=await conn.query<{projects:string[]|null}>(`WITH blocked AS MATERIALIZED (
      SELECT policy_blocked_projects('mcp') AS id UNION ALL SELECT id FROM oauth_blocked_projects($2::uuid) id WHERE $2::uuid IS NOT NULL)
    SELECT CASE WHEN EXISTS(SELECT FROM blocked) THEN ARRAY(SELECT p.id FROM projects p
      WHERE ($1::uuid[] IS NULL OR p.id=ANY($1)) AND p.id NOT IN (SELECT id FROM blocked))
      ELSE $1 END AS projects`,[token.pluginProjectIds??null,token.oauthClientId??null]);
  return {...actor,token:{...token,pluginProjectIds:row!.projects}};
}
