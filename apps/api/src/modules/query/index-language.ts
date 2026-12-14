import {Inject, Injectable, Logger} from '@nestjs/common';
import {indexingLanguageSchema, type IndexingLanguage} from '@taskcup/shared';
import {Database} from '../../core';
import {TransferWorker} from '../../core/transfer-worker';

type IndexState = {active: IndexingLanguage; requested: IndexingLanguage; source: number; cursor: string | null};
const batchSize = 400;
const beginning = '00000000-0000-0000-0000-000000000000';
export const queryIndexWork = 'query.index-language';

export function indexingDictionary(language?: IndexingLanguage) {
  const parsed = indexingLanguageSchema.safeParse(language);
  return "'pg_catalog." + (parsed.success ? parsed.data : 'russian') + "'";
}

@Injectable()
export class QueryIndexWorker extends TransferWorker {
  constructor(@Inject(Database) private readonly db: Database) {
    super({busyMs: 30, idleMs: 1000, maxIdleMs: 5000, retryMs: 2000, wakeOn:{db,queue:queryIndexWork}});
  }

  protected transferFailed() {
    Logger.warn('Unable to build the search index batch', QueryIndexWorker.name);
  }

  protected async transferBatch() {
    // Both obsolete ranges can seek on the document primary key, even when
    // there are many documents for the current language and nothing to prune.
    const pending = await this.db.pool.query(`SELECT FROM query_index_language s WHERE singleton AND (
      s.requested<>s.active OR EXISTS (SELECT FROM query_regional_documents WHERE configuration<s.active)
      OR EXISTS (SELECT FROM query_regional_documents WHERE configuration>s.active))`);
    if (!pending.rowCount) return false;
    return this.db.transaction(async ({client}) => {
      const {rows: [lock]} = await client.query<{held: boolean}>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('taskcup:query:index-language',0)) AS held");
      if (!lock?.held) return false;
      const {rows: [state]} = await client.query<IndexState>(
        'SELECT active,requested,source,cursor FROM query_index_language WHERE singleton');
      if (!state) return false;
      const {active, requested, source, cursor} = state;
      if (requested === active) {
        const cleaned = await client.query(`
          WITH obsolete AS MATERIALIZED (
            SELECT configuration,source,source_id FROM query_regional_documents
            WHERE configuration<>$1 ORDER BY configuration,source,source_id LIMIT $2
          ) DELETE FROM query_regional_documents d USING obsolete j
            WHERE (d.configuration,d.source,d.source_id)=(j.configuration,j.source,j.source_id)
            AND EXISTS (SELECT FROM query_index_language WHERE singleton AND active=requested AND active=$1 FOR KEY SHARE)`,
        [active, batchSize]);
        return Boolean(cleaned.rowCount);
      }

      const table = source === 0 ? 'issues' : 'issue_comments';
      const text = source === 0
        ? `SELECT $3,0,id,id,query_weighted_document($3,title,description) FROM batch
           UNION ALL SELECT $3,2,id,id,to_tsvector(('pg_catalog.'||$3)::regconfig,coalesce(environment,'')) FROM batch`
        : `SELECT $3,1,id,issue_id,to_tsvector(('pg_catalog.'||$3)::regconfig,body) FROM batch`;
      const {rows: [progress]} = await client.query<{id: string | null}>(`
        WITH batch AS MATERIALIZED (
          SELECT * FROM ${table} WHERE id >= $1::uuid AND ($4 OR id<>$1::uuid)
          ORDER BY id LIMIT $2 FOR SHARE
        ), written AS (
          INSERT INTO query_regional_documents(configuration,source,source_id,issue_id,terms)
           ${text}
          ON CONFLICT(configuration,source,source_id) DO UPDATE SET issue_id=excluded.issue_id,terms=excluded.terms
          WHERE (query_regional_documents.issue_id,query_regional_documents.terms)
            IS DISTINCT FROM (excluded.issue_id,excluded.terms)
        )
        SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS id`,
      [cursor ?? beginning, batchSize, requested, cursor === null]);
      if (!progress?.id && source === 1) {
        await client.query('SELECT singleton FROM query_index_language WHERE singleton FOR UPDATE');
        await client.query(`UPDATE query_index_language SET active=requested,cursor=NULL,source=0
          WHERE singleton AND requested=$1 AND source=$2 AND cursor IS NOT DISTINCT FROM $3::uuid`,
        [requested, source, cursor]);
      } else {
        await client.query(`UPDATE query_index_language SET cursor=$4,source=$5
          WHERE singleton AND requested=$1 AND source=$2 AND cursor IS NOT DISTINCT FROM $3::uuid`,
        [requested, source, cursor, progress?.id ?? null, progress?.id ? source : 1]);
      }
      return true;
    });
  }
}
