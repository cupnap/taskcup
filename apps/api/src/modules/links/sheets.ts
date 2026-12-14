import {Inject, Injectable, StreamableFile} from '@nestjs/common';
import {defaultQueryColumns, tqlMessage, type Actor, type LinksSpreadsheetFeed, type QueryCell, type QueryColumn} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import {open, unlink, type FileHandle} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {PoolClient} from 'pg';
import {ApiError} from '../../core';
import {csvCell} from '../../core/csv';
import {positiveSetting} from '../../core/token-admission';
import {QueryService, SavedFilters, queryMatchOrder, selectProjection} from '../query';

type Cell = QueryCell | Date;
type ReadActor = (client: PoolClient) => Promise<Actor>;
const batchSize = 1000;

function formatCell(value: Cell | undefined) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return String(value);
  return csvCell(Array.isArray(value) ? value.join(', ') : value);
}

@Injectable()
export class LinkedSheets {
  constructor(
    @Inject(QueryService) private readonly queries: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  private source(feed: LinksSpreadsheetFeed, currentActor: ReadActor) {
    let q = feed.q ?? '';
    let columns = feed.columns ?? defaultQueryColumns;
    return {
      q: () => q,
      columns: () => columns,
      reader: async (client: PoolClient) => {
        const reader = await currentActor(client);
        if (!feed.filterId) return reader;
        const filter = await this.filters.find(reader, feed.filterId, client);
        q = filter.q;
        columns = feed.columns ?? filter.columns;
        return filter.share.kind === 'public' && filter.share.id ? {...reader, readProjectId: filter.share.id} : reader;
      },
    };
  }

  async validate(actor: Actor, feed: LinksSpreadsheetFeed, signal: AbortSignal) {
    const source = this.source(feed, async () => actor);
    await this.queries.timed(actor, async (client, catalog, reader, audience) => {
      this.queries.projectColumns(reader, source.columns(), catalog, [], audience);
      await this.queries.validateWithCatalog(client, reader, catalog, source.q());
    }, 'interactive', signal, source.reader);
  }

  private async writeRows(client: PoolClient, file: FileHandle, columns: readonly QueryColumn[], maximum: number) {
    await file.writeFile(columns.join(',') + '\r\n');
    let total = 0;
    for (;;) {
      const {rows} = await client.query<Record<string, Cell>>('FETCH FORWARD ' + batchSize + ' FROM link_feed_rows');
      total += rows.length;
      if (total > maximum) throw new ApiError(422, 'TQL_EXPORT_LIMIT', tqlMessage('exportLimit', 'en', String(maximum)));
      await file.writeFile(rows.map(row => columns.map(column => formatCell(row[column])).join(',') + '\r\n').join(''));
      if (rows.length < batchSize) return;
    }
  }

  async download(actor: Actor, feed: LinksSpreadsheetFeed, reader: ReadActor, checkCurrent: () => Promise<Actor>, signal: AbortSignal) {
    const source = this.source(feed, reader);
    let file: FileHandle | undefined;
    try {
      const scope = await this.queries.exportSnapshot(actor, source.q, async (client, plan, catalog, current, audience) => {
        const {scope} = await this.queries.exportPolicy(client, current, plan, true);
        if (scope === 'blocked')
          throw new ApiError(403, 'POLICIES_EXPORT_DENIED', 'Data policy prohibits exporting these issues');
        const values = [...plan.values];
        const columns = source.columns();
        const projection = this.queries.projectColumns(current, columns, catalog, values, audience);
        const maxRows = positiveSetting('QUERY_EXPORT_MAX_ROWS', 50_000);
        const path = join(tmpdir(), 'taskcup-link-feed-' + randomUUID());
        file = await open(path, 'wx+', 0o600);
        await unlink(path);
        const allowed = ' WHERE q."projectId" NOT IN (' + this.queries.blockedExportProjects(true) + ')';
        const order = ' ORDER BY ' + queryMatchOrder(plan) + ' LIMIT $' + values.push(maxRows + 1);
        await client.query('DECLARE link_feed_rows NO SCROLL CURSOR FOR ' +
          selectProjection(projection.columns, plan.sql, false, projection.relations) + allowed + order, values);
        await this.writeRows(client, file, columns, maxRows);
        return scope;
      }, signal, source.reader);
      // The source may have been revoked while the database was preparing the CSV.
      const current = await checkCurrent();
      if (feed.filterId) await this.filters.find(current, feed.filterId);
      const disposition = scope === 'partial' ? 'attachment; filename="issues-partial.csv"' : 'attachment; filename="issues.csv"';
      return {scope, file: new StreamableFile(file!.createReadStream({start: 0, signal}), {type: 'text/csv; charset=utf-8', disposition})};
    } catch (error) {
      await file?.close();
      // A filter editor can change the query after a link has been shared.
      // Compiler diagnostics can quote parts of that query.
      if (error instanceof ApiError && error.getStatus() === 400)
        throw new ApiError(422, 'LINKS_FEED_QUERY_UNAVAILABLE', 'The feed query cannot be evaluated');
      throw error;
    }
  }
}
