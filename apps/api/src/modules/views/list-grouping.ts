import {Inject, Injectable} from '@nestjs/common';
import type {Actor, IssueListGrouping, ListGroupingPreference} from '@taskcup/shared';
import {ApiError, Database} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';

@Injectable()
export class ListGrouping {
  constructor(@Inject(Database) private readonly db: Database) {}

  async read(actor: Actor): Promise<ListGroupingPreference> {
    const {rows: [saved]} = await this.db.pool.query<ListGroupingPreference>(
      'SELECT group_by AS "groupBy" FROM views_list_grouping WHERE user_id=$1', [actor.id]);
    return saved ?? {groupBy: null};
  }

  async change(actor: Actor, groupBy: IssueListGrouping | null, expected: IssueListGrouping | null) {
    return this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      await client.query('INSERT INTO views_list_grouping(user_id) VALUES($1) ON CONFLICT DO NOTHING', [actor.id]);
      const {rows: [saved]} = await client.query<ListGroupingPreference>(`
        UPDATE views_list_grouping SET group_by=$2 WHERE user_id=$1 AND group_by IS NOT DISTINCT FROM $3
        RETURNING group_by AS "groupBy"`, [actor.id, groupBy, expected]);
      if (!saved) throw new ApiError(409, 'LIST_GROUPING_STALE', 'The grouping changed. Select a grouping again after it reloads.');
      return saved;
    });
  }
}
