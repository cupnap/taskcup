import {createHash} from 'node:crypto';
import {Inject, Injectable} from '@nestjs/common';
import type {Actor, SavedReport} from '@taskcup/shared';
import {AccessService, ApiError, Database} from '../../core';
import {QueryService, SavedFilters} from '../query';

const filterMention = /\bfilter\b/i;

@Injectable()
export class SavedReportFilterObservations {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  observe(actor: Actor, projectId: string, reportId: string) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (!await this.access.can(actor, 'report.view', {projectId}, client, 'read')) return;
      const {rows:[report]} = await client.query<Pick<SavedReport,'layout'>>(
        'SELECT layout FROM report_saved WHERE project_id=$1 AND id=$2',[projectId,reportId],
      );
      if (!report) return;
      const sources = report.layout.widgets.map(({source}) => source);
      const ids = sources.flatMap(source => source.kind === 'filter' ? [source.id] : []);
      const direct = new Set(ids.map(id => id.toLowerCase()));
      const readable = await this.filters.readableTexts(actor,[...direct],client);
      const queries = sources.map(source => {
        if (source.kind === 'tql') return source.q;
        const filter = readable.get(source.id);
        return filter?.projectId && filter.projectId !== projectId ? undefined : filter?.q;
      });
      const nested = queries.some(query => query !== undefined && filterMention.test(query));
      const expand = nested ? await this.search.filterExpander(client,actor) : undefined;
      const resolved = new Map<string,string|null>();
      const signature = createHash('sha256');
      for (const [index,source] of sources.entries()) {
        const query = queries[index];
        if (query !== undefined && !resolved.has(query)) {
          if (!expand || !filterMention.test(query)) resolved.set(query,query);
          else {
            try {
              resolved.set(query,await expand(query));
            } catch (error) {
              if (!(error instanceof ApiError) || error.getStatus() >= 500) throw error;
              resolved.set(query,null);
            }
          }
        }
        const scope = query !== undefined && source.kind === 'filter' ? readable.get(source.id)?.projectId : undefined;
        signature.update(JSON.stringify([scope,query === undefined ? null : resolved.get(query)]));
      }
      return {direct,nested,signature:signature.digest('hex')};
    });
  }
}
