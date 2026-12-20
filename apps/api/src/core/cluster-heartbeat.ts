import type {PoolClient} from 'pg';

// A replica that reported within this window is serving traffic.
export const activeHeartbeat = "statement_timestamp()-interval '20 seconds'";

export const releaseName = () => process.env.TASKCUP_RELEASE_VERSION ?? 'development';

// During a rolling upgrade replicas of two releases take turns at the same work.
export const otherReleaseActive = (release:string) =>
  `EXISTS(SELECT FROM cluster_nodes WHERE release<>${release} AND seen_at>=${activeHeartbeat})`;

export async function otherReleaseWorks(client:Pick<PoolClient,'query'>) {
  const {rows:[row]}=await client.query<{active:boolean}>(`SELECT ${otherReleaseActive('$1')} AS active`,[releaseName()]);
  return row!.active;
}
