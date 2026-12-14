import { Inject, Injectable } from '@nestjs/common';
import type { Actor, CreateVersion, ReleaseVersionInput, UpdateVersion } from '@taskcup/shared';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { queueVersionTransfer } from './transfer';
import {
  checkVersionDates, ensureVersionName, findVersion, insertVersion, lockVersionCatalogue, lockVersionOperation, presentVersion,
  publishVersion, requireIdleVersions, versionColumns, versionState, type Operation, type VersionRow,
} from './store';

@Injectable()
export class Releases {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private write<T>(
    actor: Actor, projectId: string, work: (tx: Transaction) => Promise<T>,
  ) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'releases.manage', projectId, client);
      return work(tx);
    });
  }

  create(actor: Actor, projectId: string, input: CreateVersion) {
    return this.write(actor, projectId, async tx => {
      await lockVersionCatalogue(tx.client, projectId);
      const created = await insertVersion(tx.client, projectId, input);
      publishVersion(tx, actor.id, created, 'create');
      return presentVersion(created);
    });
  }

  update(actor: Actor, projectId: string, id: string, input: UpdateVersion) {
    return this.write(actor, projectId, async tx => {
      await lockVersionCatalogue(tx.client, projectId);
      await findVersion(tx.client, projectId, id);
      await lockVersionOperation(tx.client, id);
      const before = await findVersion(tx.client, projectId, id);
      await requireIdleVersions(tx.client, [id]);
      const updated = {...before, ...input};
      checkVersionDates(updated.startDate, updated.releaseDate);
      if (updated.name !== before.name) await ensureVersionName(tx.client, projectId, updated.name, id);
      const {rows: [row]} = await tx.client.query<VersionRow>(
        `UPDATE release_versions SET name=$2,description=$3,start_date=$4,release_date=$5 WHERE id=$1 RETURNING ${versionColumns}`,
        [id, updated.name, updated.description, updated.startDate, updated.releaseDate],
      );
      publishVersion(tx, actor.id, before, 'update');
      return presentVersion(row!);
    });
  }

  state(actor: Actor, projectId: string, id: string, action: 'release' | 'unrelease' | 'archive' | 'unarchive', input?: ReleaseVersionInput) {
    return this.write(actor, projectId, async tx => {
      const ids = input?.moveToId ? [id, input.moveToId] : [id];
      for (const versionId of ids) await findVersion(tx.client, projectId, versionId);
      await lockVersionOperation(tx.client, id, ids);
      const before = await findVersion(tx.client, projectId, id);
      await requireIdleVersions(tx.client, ids);
      const archiving = action === 'archive' || action === 'unarchive';
      const released = archiving ? before.released : action === 'release';
      const archived = archiving ? action === 'archive' : before.archived;
      if (archiving ? archived === before.archived : before.archived || released === before.released) throw versionState();
      let date = before.releaseDate;
      if (action === 'release') {
        date = input?.releaseDate ?? date ?? new Date().toISOString().slice(0, 10);
        checkVersionDates(before.startDate, date);
        if (input?.moveToId) {
          const target = await this.target(tx, before, input.moveToId);
          if (target.released) throw versionState();
          return queueVersionTransfer(tx, actor.id, projectId, before.id, target.id, 'release', date);
        }
      }
      const {rows: [row]} = await tx.client.query<VersionRow>(
        `UPDATE release_versions SET released=$2,archived=$3,release_date=$4 WHERE id=$1 RETURNING ${versionColumns}`,
        [id, released, archived, date],
      );
      publishVersion(tx, actor.id, before, action);
      return presentVersion(row!);
    });
  }

  private async target(tx: Transaction, source: VersionRow, id: string) {
    const other = await findVersion(tx.client, source.projectId, id);
    if (other.id === source.id) throw new ApiError(400, 'INVALID_INPUT', 'Select a different version');
    if (other.archived) throw versionState();
    return other;
  }

  async remove(actor: Actor, projectId: string, id: string, action: Extract<Operation, 'delete' | 'merge'>, targetId?: string) {
    return this.write(actor, projectId, async tx => {
      const ids = targetId ? [id, targetId] : [id];
      for (const versionId of ids) await findVersion(tx.client, projectId, versionId);
      await lockVersionOperation(tx.client, id, ids);
      const source = await findVersion(tx.client, projectId, id);
      const target = targetId ? await this.target(tx, source, targetId) : null;
      await requireIdleVersions(tx.client, ids);
      return queueVersionTransfer(tx, actor.id, projectId, source.id, target?.id ?? null, action);
    });
  }

  reorder(actor: Actor, projectId: string, id: string, beforeId: string | null) {
    return this.write(actor, projectId, async tx => {
      await lockVersionCatalogue(tx.client, projectId);
      const source = await findVersion(tx.client, projectId, id);
      if (beforeId?.toLowerCase() === source.id) return presentVersion(source);
      if (beforeId) await findVersion(tx.client, projectId, beforeId);
      await tx.client.query('SET CONSTRAINTS release_versions_position DEFERRED');
      await tx.client.query(
        `WITH current_order AS (
           SELECT id,row_number() OVER (ORDER BY position DESC) AS ordinal
           FROM release_versions WHERE project_id=$1 AND id<>$2
         ), ordered AS (
           SELECT id,ordinal*2 AS key FROM current_order
           UNION ALL
           SELECT $2,coalesce((SELECT ordinal*2-1 FROM current_order WHERE id=$3),
             (SELECT coalesce(max(ordinal),0)*2+1 FROM current_order))
         ), positions AS (
           SELECT id,row_number() OVER (ORDER BY key DESC)::integer AS position FROM ordered
         )
         UPDATE release_versions v SET position=p.position FROM positions p
         WHERE v.id=p.id AND v.position<>p.position`,
        [projectId, id, beforeId],
      );
      publishVersion(tx, actor.id, source, 'reorder');
      return presentVersion(await findVersion(tx.client, projectId, id));
    });
  }
}
