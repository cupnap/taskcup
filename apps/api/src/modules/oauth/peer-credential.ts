import type {TokenScope} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {admittedAccount} from '../../core/selectable-people';
import type {SecretStore} from '../secrets';
import {linkSecret,type GrantBundle} from './peer-state';

const issueScopes=['read','write'] satisfies TokenScope[];

export async function readPeerIssueCredential(client:Pick<PoolClient,'query'>,secrets:SecretStore,peerId:string,ownerId:string) {
  const {rows:[row]}=await client.query<{id:string;origin:string}>(`
    SELECT l.id,p.origin FROM oauth_peer_links l JOIN oauth_peers p ON p.id=l.peer_id JOIN users u ON u.id=l.user_id
    WHERE l.peer_id=$1 AND l.user_id=$2 AND NOT l.invalidated AND l.phase='connected'
      AND l.expires_at>statement_timestamp() AND p.enabled AND p.deleted_at IS NULL AND ${admittedAccount('u')}`,[peerId,ownerId]);
  if (!row) return;
  const secret=await secrets.read(client,linkSecret(row.id));
  if (!secret) return;
  const bundle=JSON.parse(secret) as GrantBundle;
  if (bundle.origin===row.origin && issueScopes.every(scope=>bundle.granted?.includes(scope)))
    return bundle.access;
}
