import {registerBackfill} from '../../core/backfills';
import {restNumericIdBackfillName,restNumericIdResources} from '../../core/rest-ids';

for (const resource of restNumericIdResources) {
  registerBackfill({
    name:restNumericIdBackfillName(resource),
    touches:[resource],
    portion:256,
    async fill(client,after,size) {
      const {rows} = await client.query<{id:string}>(
        `SELECT id FROM ${resource} WHERE rest_id IS NULL${after ? ' AND id>$2' : ''}
         ORDER BY id LIMIT $1 FOR NO KEY UPDATE`,
        after ? [size,after] : [size],
      );
      if (rows.length)
        await client.query(
          `UPDATE ${resource} SET rest_id=DEFAULT WHERE id=ANY($1::uuid[])`,
          [rows.map(row => row.id)],
        );
      return {lastId:rows.at(-1)?.id ?? null,count:rows.length};
    },
  });
}
