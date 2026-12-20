import {Inject, Injectable} from '@nestjs/common';
import {defaultQueryColumns, issueExportColumnText, tqlMessage, type Actor, type AppLocale, type ExportFormat, type SearchExportInput} from '@taskcup/shared';
import type {FileHandle} from 'node:fs/promises';
import type {PoolClient} from 'pg';
import {AccessService, ApiError} from '../../core';
import {IssueActivity, IssueReader} from '../issues';
import {
  coreExportColumns, queryMatchOrder, QueryService, SavedFilters, selectProjection,
  type QueryFieldAudience, type QueryFieldCatalog,
} from '../query';
import {checkExportIssues, checkExportManifest, snapshotExportAccess, type ExportAccessManifest} from './access-manifest';
import {commentDetails, descriptions, exportDetails} from './details';
import {flattenedRows} from './flat-rows';
import {exportFileLimit, exportWriter, maxExportBytes, packageExport, temporaryExport} from './files';
import {serializeExport, type ExportColumn, type ExportRow, type RowDocument} from './formats';
import {compressPart, flatJobFormat, flatJobRecords, listWidths, stageRecords} from './job-content';
import {pdfFormat} from './pdf-drawing';
import {renderIssuePdf} from './pdf-issues';
import {exportRegion, regionalExportLabel, type RegionalExport} from './regional';
import {readExportSettings, synchronousExportLimit} from './settings';

type SearchExport = SearchExportInput;
type Scope = 'full' | 'partial';
type Profile = {language: AppLocale; zone: string};
export type ExportResult = {file: FileHandle; scope: Scope; filename: string; locale?: AppLocale};
export type ExportLayout = {names: string[]; columns: ExportColumn[]; scope: Scope; language: Profile['language']; zone: string};
export type ExportRecord = {
  row: ExportRow; document?: RowDocument; access?: {related: string[]; attachmentProject?: string};
};
type DetailRows = Awaited<ReturnType<typeof exportDetails>>;
async function* flattenBatches(batches: AsyncIterable<ExportRow[]>) {
  for await (const rows of batches) yield* rows;
}
const denied = () => new ApiError(403, 'POLICIES_EXPORT_DENIED', 'Data policy prohibits exporting these issues');
const exportableProjects = "i.project_id NOT IN (SELECT policy_blocked_projects('export'))";
const extraColumns = ['project', 'creator', 'resolution', 'securityLevel', 'storyPoints', 'archivedAt'];
const detailColumns = ['description', 'comments', 'attachmentNames', 'parent', 'links'];
const allFields = ({fields, format, columns}: SearchExport) =>
  fields === 'all' || format === 'print-details' || format === 'pdf-details'
  || (fields !== 'current' && (format === 'docx' || (format === 'xml' && !columns)));
const selectedColumns = ({columns}: SearchExport) => columns ?? [...defaultQueryColumns];
const feed = (format: ExportFormat) => format === 'rss' || format === 'rss-comments';
function allColumns(catalog: QueryFieldCatalog, projects: Set<string>) {
  const fields = [...catalog.values()].filter(field => !field.quoted && !field.closed && field.column && (!field.forProjects || field.forProjects(projects)));
  return [...new Set([...coreExportColumns, ...extraColumns, ...fields.map(field => field.name)])];
}

const localFormats = new Set<ExportFormat>(['html', 'print-list', 'print-details', 'docx', 'pdf', 'pdf-details']);
function columnsFor(projected: readonly ExportColumn[], detail: readonly string[], catalog: QueryFieldCatalog,
  format: ExportFormat, language: Profile['language'], all = false, region?: RegionalExport) {
  const names = new Map([...catalog.values()].filter(field => !field.quoted).map(field => [field.name, field.label]));
  return [...projected, ...detail.map(name => ({name}))].map(column => {
    if (region) return {...column, label: regionalExportLabel(region, column.name, names.get(column.name), issueExportColumnText(region.locale, column.name))};
    if (!localFormats.has(format)) {
      return all || format === 'xml' ? {...column, label: names.get(column.name)} : column;
    }
    const label = names.get(column.name)
      ?? issueExportColumnText(language, column.name);
    return {...column, label};
  });
}

async function profile(client: PoolClient, actor: Actor, locale = actor.language) {
  const {rows: [result]} = await client.query<Profile>(
    `SELECT coalesce($2::text,localization_user_language(coalesce(language_preference,language),language_inherited)) AS language,
      coalesce(time_zone,admin_site_setting_text('timeZone')) AS zone FROM users WHERE id=$1`, [actor.id, locale ?? null],
  );
  return result!;
}

@Injectable()
export class IssueExports {
  constructor(
    @Inject(QueryService) private readonly search: QueryService,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
    @Inject(IssueReader) private readonly issues: IssueReader,
    @Inject(IssueActivity) private readonly activity: IssueActivity,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async validateJob(actor: Actor, input: SearchExport, signal: AbortSignal) {
    const sample = await this.search.exportSnapshot(actor, this.filters.exportSource(actor, input.q, input.filterId),
      async (client, plan, catalog, reader, audience) => {
        const {scope} = await this.search.exportPolicy(client, reader, plan);
        if (scope === 'blocked') throw denied();
        const names = await this.jobColumns(client, catalog, reader, input, plan);
        const getRows = this.projectBatch(reader, names, catalog, audience);
        const {maxRows} = await readExportSettings(client);
        // Bound the sample to the configured row ceiling and spread it across the
        // matches. Its serialized size estimates byte usage without staging a job.
        const values = [...plan.values];
        const {rows} = await client.query<{id: string; total: number}>(`
          WITH matches AS MATERIALIZED (
            SELECT id FROM (${plan.selectMatches('i.id,i.project_id')}) matches
            WHERE project_id NOT IN (SELECT policy_blocked_projects('export')) LIMIT $${values.push(maxRows + 1)}
          ), numbered AS (
            SELECT id,row_number() OVER () AS n,count(*) OVER ()::int AS total FROM matches
          )
          SELECT id,total FROM numbered WHERE (n-1)%greatest(1,ceil(total/32.0)::int)=0`, values);
        const total = rows[0]?.total ?? 0;
        if (!total || total > maxRows) return;
        const ids = rows.map(row => row.id);
        const {language, zone} = await profile(client, actor, input.locale);
        const columns = this.layoutColumns(input, catalog, getRows.columns, language);
        const records = await this.hydrateBatch(client, reader, input, await getRows.read(client, ids), ids);
        return {records, total, columns, scope, language, zone};
      }, signal, this.filters.reader(actor, input.filterId));
    if (!sample) return;
    const {records, total, columns, language, zone, scope} = sample;
    const staged = await stageRecords(records, input.format);
    if (staged.length * total / records.length > maxExportBytes) throw exportFileLimit();
    if (pdfFormat(input.format)) {
      const pdf = {columns, language, scope, timeZone: zone, detailed: input.format === 'pdf-details'};
      const preview = await this.previewPdfSize(pdf, records, signal);
      const empty = total === records.length ? 0 : await this.previewPdfSize(pdf, [], signal);
      if (empty + Math.max(0, preview - empty) * total / records.length > maxExportBytes) throw exportFileLimit();
      return;
    }
    const data = flatJobFormat(input) ? flatJobRecords(columns, records, listWidths({}, records)) : {columns, records};
    const serializer = serializeExport(input.format, data.columns, language, zone, scope);
    const body = Buffer.from((data.records as ExportRecord[]).map(({row, document}) => serializer.row(row, document)).join(''));
    const estimated = serializer.package ? (await compressPart(body)).length : body.length;
    if (estimated * total / records.length + Buffer.byteLength(serializer.start + serializer.end) > maxExportBytes)
      throw exportFileLimit();
  }

  private async previewPdfSize(pdf: Omit<Parameters<typeof renderIssuePdf>[0], 'rows'>, records: ExportRecord[], signal: AbortSignal) {
    let size = 0;
    async function* rows() { for (const {row} of records) yield row; }
    await renderIssuePdf({...pdf, rows: rows()}, bytes => {
      size += bytes.length;
      if (size > maxExportBytes) return Promise.reject(exportFileLimit());
      return Promise.resolve();
    }, signal);
    return size;
  }

  initializeJob(client: PoolClient, actor: Actor, input: SearchExport, jobId: string) {
    const {q, filterId, format} = input;
    return this.search.planExportOnClient(client, actor, this.filters.exportSource(actor, q, filterId),
      async (connection, plan, catalog, reader, audience) => {
        const {scope} = await this.search.exportPolicy(connection, reader, plan);
        if (scope === 'blocked') throw denied();
        const {language, zone} = await profile(connection, actor, input.locale);
        const {maxRows} = await readExportSettings(connection);
        const hydrated = allFields(input) || feed(format);
        const names = await this.jobColumns(connection, catalog, reader, input, plan);
        const columns = this.layoutColumns(input, catalog, this.projectBatch(reader, names, catalog, audience).columns, language);
        const values = [...plan.values];
        const order = queryMatchOrder(plan);
        const sorted = plan.selectOrdered(exportableProjects);
        const limit = '$' + values.push(maxRows + 1);
        const size = '$' + values.push(hydrated || pdfFormat(format) ? 500 : 2000);
        const id = '$' + values.push(jobId);
        const {rows: [count]} = await connection.query<{total: number}>(`
          WITH page AS (
            SELECT q.* FROM (${sorted}) q ORDER BY ${order} LIMIT ${limit}
          ), matched AS (
            SELECT q.id,(row_number() OVER (ORDER BY ${order})-1) AS ordinal
            FROM page q
          ), batches AS (
            INSERT INTO issue_export_batches(job_id,position,issue_ids)
            SELECT ${id}::uuid,(ordinal/${size}::int)::int,array_agg(id ORDER BY ordinal)
            FROM matched GROUP BY (ordinal/${size}::int)::int RETURNING cardinality(issue_ids) AS n
          )
          SELECT coalesce(sum(n),0)::int AS total FROM batches`, values);
        const total = count!.total;
        if (total > maxRows) throw new ApiError(422, 'TQL_EXPORT_LIMIT', tqlMessage('exportLimit', language, String(maxRows)));
        return {total, layout: {names, columns, scope, language, zone} satisfies ExportLayout};
      }, this.filters.reader(actor, filterId));
  }

  private async jobColumns(client: PoolClient, catalog: QueryFieldCatalog, reader: Actor, input: SearchExport,
    plan: Parameters<QueryService['exportPolicy']>[2]) {
    if (!allFields(input)) return feed(input.format) ? ['key', 'title', 'createdAt'] : selectedColumns(input);
    const possible = plan.selectProjects(this.access.accessibleProjects(reader, 'issue.view'));
    const {rows} = await client.query<{id: string}>(
      `SELECT id FROM (${possible.sql}) p WHERE id NOT IN (SELECT policy_blocked_projects('export'))`, [...possible.values],
    );
    return allColumns(catalog, new Set(rows.map(row => row.id)));
  }

  private layoutColumns(input: SearchExport, catalog: QueryFieldCatalog, projected: ExportColumn[], language: Profile['language']) {
    const details = allFields(input) ? detailColumns : feed(input.format) ? ['description'] : [];
    return columnsFor(projected, details, catalog, input.format, language, allFields(input));
  }

  jobRows(client: PoolClient, actor: Actor, input: SearchExport, layout: ExportLayout, ids: string[]) {
    return this.search.exportOnClient(client, actor, async (connection, catalog, reader, audience) => {
      await checkExportIssues(connection, this.access, reader, ids);
      const getRows = this.projectBatch(reader, layout.names, catalog, audience);
      const records = await this.hydrateBatch(connection, reader, input, await getRows.read(connection, ids), ids);
      return {records, manifest: await snapshotExportAccess(connection, this.access, reader, layout, records)};
    }, this.filters.reader(actor, input.filterId));
  }

  readJobSnapshot<T>(actor: Actor, signal: AbortSignal, read: (client: PoolClient) => Promise<T>) {
    return this.search.readExportSnapshot(actor, signal, read);
  }

  jobReader(client: PoolClient, actor: Actor, filterId: string | undefined) {
    return this.filters.reader(actor, filterId)?.(client) ?? Promise.resolve(actor);
  }

  checkJobAccess(client: PoolClient, reader: Actor, ids: string[], manifests: ExportAccessManifest[]) {
    return checkExportManifest(client, this.access, reader, ids, manifests);
  }

  private async hydrateBatch(client: PoolClient, reader: Actor, input: SearchExport, projected: ExportRow[], ids: string[]) {
    if (allFields(input)) {
      const comments = await this.activity.exportComments(reader, ids, client);
      return this.joinDetails(projected, await exportDetails(client, this.access, reader, ids, commentDetails(comments)));
    }
    if (input.format === 'rss-comments') {
      const comments = commentDetails(await this.activity.exportComments(reader, ids, client));
      return projected.map(row => ({row, document: {comments: comments.get(String(row.id))}}));
    }
    if (input.format === 'rss') {
      const docs = await descriptions(client, this.access, reader, ids);
      return projected.map(row => ({row: {...row, description: docs.get(String(row.id))?.text ?? ''}}));
    }
    return projected.map(row => ({row}));
  }

  renderJobPdf(input: SearchExport, layout: ExportLayout, records: AsyncIterable<ExportRecord[]>, signal: AbortSignal) {
    return this.build(signal, async write => {
      async function* rows() {
        for await (const batch of records) for (const {row} of batch) yield row;
      }
      await renderIssuePdf({...layout, timeZone: layout.zone, rows: rows(), detailed: input.format === 'pdf-details'}, write, signal);
      return {scope: layout.scope, filename: this.searchFilename(layout.scope)};
    });
  }

  async searchResult(actor: Actor, input: SearchExport, signal: AbortSignal) {
    const {q, filterId, format, locale} = input;
    const sourceQuery = this.filters.exportSource(actor, q, filterId);
    const requestedAll = allFields(input);
    const viewer = locale ? {...actor, language: locale} : actor;
    let rows = 0;
    const countRows = (size: number) => {rows += size;};
    const result = await this.build(signal, write => this.search.exportSnapshot(viewer, sourceQuery, async (client, plan, catalog, reader, audience) => {
      const {scope} = await this.search.exportPolicy(client, reader, plan);
      if (scope === 'blocked') throw denied();
      const {language, zone} = await profile(client, viewer);
      const region = await exportRegion(client, viewer, format);
      const result = {scope, filename: this.searchFilename(scope), locale: region?.locale};
      const {maxRows: ceiling} = await readExportSettings(client);
      const maxRows = Math.min(ceiling, synchronousExportLimit());
      const backgroundAvailable = ceiling > maxRows;
      const sorted = plan.selectOrdered(exportableProjects);
      if (!requestedAll && format !== 'rss' && format !== 'rss-comments') {
        const values = [...plan.values];
        const projection = this.search.projectColumns(reader, selectedColumns(input), catalog, values, audience);
        const source = selectProjection(projection.columns, sorted, false, projection.relations, region?.locale);
        const columns = columnsFor(projection.columns, [], catalog, format, language, false, region);
        const serializer = serializeExport(format, columns, language, zone, scope, undefined, 0, region);
        await client.query('DECLARE export_issues NO SCROLL CURSOR FOR ' + source + ' ORDER BY '
          + queryMatchOrder(plan) + ' LIMIT $' + values.push(maxRows + 1), values);
        if (pdfFormat(format)) {
          const batches = this.cursorRows(client, language, maxRows, 1000, backgroundAvailable, countRows);
          await renderIssuePdf({columns, language, timeZone: zone, scope, detailed: false, rows: flattenBatches(batches)}, write, signal);
        } else await this.copyCursor(client, write, serializer, language, maxRows, 1000, backgroundAvailable, undefined, countRows);
        return {...result, package: serializer.package};
      }

      const values = [...plan.values];
      await client.query('DECLARE export_issues NO SCROLL CURSOR FOR SELECT q.id FROM (' + sorted + ') q ORDER BY '
        + queryMatchOrder(plan) + ' LIMIT $' + values.push(maxRows + 1), values);
      const possible = plan.selectProjects(this.access.accessibleProjects(reader, 'issue.view'));
      const {rows: projects} = await client.query<{id: string}>(
        `SELECT id FROM (${possible.sql}) p WHERE id NOT IN (SELECT policy_blocked_projects('export'))`, [...possible.values],
      );
      const names = requestedAll ? allColumns(catalog, new Set(projects.map(project => project.id))) : ['key', 'title', 'createdAt'];
      const details = requestedAll ? detailColumns : ['description'];
      const getRows = this.projectBatch(reader, names, catalog, audience, region?.locale);
      const columns = columnsFor(getRows.columns, details, catalog, format, language, requestedAll, region);
      const hydrate = async (rows: ExportRow[]) => {
        const ids = rows.map(row => String(row.id));
        return this.hydrateBatch(client, reader, input, await getRows.read(client, ids), ids);
      };
      if (requestedAll && (format === 'csv' || format === 'excel-csv' || format === 'xlsx')) {
        async function* projected(batches: AsyncIterable<ExportRow[]>) {
          for await (const batch of batches) yield (await hydrate(batch)).map(({row}) => row);
        }
        const input = projected(this.cursorRows(client, language, maxRows, 100, backgroundAvailable, countRows));
        return flattenedRows(input, columns, async (layout, rows) => {
          const serializer = serializeExport(format, layout, language, zone, scope, undefined, 0, region);
          await write(serializer.start);
          let chunk = '';
          for await (const row of rows) {
            chunk += serializer.row(row);
            if (chunk.length < 65_536) continue;
            await write(chunk);
            chunk = '';
          }
          await write(chunk + serializer.end);
          return {...result, package: serializer.package};
        });
      }
      const serializer = serializeExport(format, columns, language, zone, scope);
      if (pdfFormat(format)) {
        const batches = this.cursorRows(client, language, maxRows, 100, backgroundAvailable, countRows);
        async function* rows() {
          for await (const batch of batches) for (const {row} of await hydrate(batch)) yield row;
        }
        await renderIssuePdf({columns, language, timeZone: zone, scope, detailed: format === 'pdf-details', rows: rows()}, write, signal);
      } else await this.copyCursor(client, write, serializer, language, maxRows, 100, backgroundAvailable, hydrate, countRows);
      return {...result, package: serializer.package};
    }, signal, this.filters.reader(viewer, filterId)));
    return {...result, rows};
  }

  single(actor: Actor, key: string, format: ExportFormat, signal: AbortSignal) {
    return this.build(signal, write => this.search.timed(actor, async (client, catalog, reader, audience) => {
      const found = await this.issues.findReadable(reader, {key}, client);
      const blocked = await client.query("SELECT FROM policy_blocked_projects('export') id WHERE id=$1", [found.projectId]);
      if (blocked.rowCount) throw denied();
      const {language, zone} = await profile(client, reader);
      const getRows = this.projectBatch(reader, allColumns(catalog, new Set([found.projectId])), catalog, audience);
      const rows = await getRows.read(client, [found.id]);
      const comments = await this.activity.exportComments(reader, [found.id], client);
      const detailed = await exportDetails(client, this.access, reader, [found.id], commentDetails(comments));
      const columns = columnsFor(getRows.columns, detailColumns, catalog, format, language, true);
      if (pdfFormat(format)) {
        const records = this.joinDetails(rows, detailed);
        async function* values() { for (const {row} of records) yield row; }
        await renderIssuePdf({columns, language, timeZone: zone, scope: 'full', detailed: true, rows: values(), issue: found}, write, signal);
        return {scope: 'full', filename: found.key};
      }
      const serializer = serializeExport(format, columns, language, zone, 'full', found);
      await write(serializer.start);
      for (const {row, document} of this.joinDetails(rows, detailed)) await write(serializer.row(row, document));
      await write(serializer.end);
      return {scope: 'full', package: serializer.package, filename: found.key};
    }, 'export', signal));
  }

  private projectBatch(reader: Actor, names: string[], catalog: QueryFieldCatalog, audience: QueryFieldAudience, locale?: AppLocale) {
    const batches: {columns: ExportColumn[]; sql: string; values: unknown[]}[] = [];
    for (let offset = 0; offset < names.length; offset += 200) {
      const values: unknown[] = [null];
      const projection = this.search.projectColumns(reader, names.slice(offset, offset + 200), catalog, values, audience, '$1');
      const source = `SELECT i.id,p.key || '-' || i.number AS key,i.title FROM unnest($1::uuid[]) wanted(id)
        JOIN issues i USING(id) JOIN projects p ON p.id=i.project_id`;
      const sql = selectProjection(projection.columns, source, true, projection.relations, locale);
      batches.push({columns: projection.columns, sql, values});
    }
    return {
      columns: batches.flatMap(batch => batch.columns),
      async read(client: PoolClient, ids: string[]) {
        const byId = new Map<string, ExportRow>();
        for (const batch of batches) {
          const {rows} = await client.query<ExportRow>(batch.sql, [ids, ...batch.values.slice(1)]);
          for (const row of rows) {
            const id = String(row.id);
            byId.set(id, {...byId.get(id), ...row});
          }
        }
        return ids.map(id => byId.get(id)!);
      },
    };
  }

  private joinDetails(projected: ExportRow[], details: DetailRows) {
    return projected.map(row => {
      const detail = details.get(String(row.id));
      return {row: {...row, ...detail?.values}, document: detail?.document, access: detail?.access};
    });
  }

  private async copyCursor(client: PoolClient, write: ReturnType<typeof exportWriter>, serializer: ReturnType<typeof serializeExport>,
    language: Profile['language'], maxRows: number, batchSize: number, backgroundAvailable: boolean,
    hydrate = async (rows: ExportRow[]): Promise<{row: ExportRow; document?: RowDocument}[]> => rows.map(row => ({row, document: undefined})),
    countRows?: (size: number) => void,
  ) {
    await write(serializer.start);
    for await (const rows of this.cursorRows(client, language, maxRows, batchSize, backgroundAvailable, countRows))
      await write((await hydrate(rows)).map(({row, document}) => serializer.row(row, document)).join(''));
    await write(serializer.end);
  }

  private async* cursorRows(client: PoolClient, language: Profile['language'], maxRows: number, batchSize: number, backgroundAvailable: boolean,
    countRows?: (size: number) => void,
  ) {
    let total = 0;
    for (;;) {
      const {rows} = await client.query<ExportRow>('FETCH FORWARD ' + batchSize + ' FROM export_issues');
      total += rows.length;
      if (total > maxRows)
        throw new ApiError(422, 'TQL_EXPORT_LIMIT', tqlMessage('exportLimit', language, String(maxRows)), {backgroundAvailable});
      countRows?.(rows.length);
      if (rows.length) yield rows;
      if (rows.length < batchSize) break;
    }
  }

  private searchFilename(scope: Scope) {
    return scope === 'partial' ? 'issues-partial' : 'issues';
  }

  private async build(signal: AbortSignal,
    copy: (write: ReturnType<typeof exportWriter>) => Promise<Omit<ExportResult, 'file'> & {package?: ReturnType<typeof serializeExport>['package']}>,
  ): Promise<ExportResult> {
    const file = await temporaryExport();
    try {
      const result = await copy(exportWriter(file));
      if (!result.package) return {...result, file};
      const output = await packageExport(file.createReadStream({start: 0}), result.package.path, result.package.parts, signal);
      await file.close();
      return {...result, file: output};
    } catch (error) {
      await file.close();
      throw error;
    }
  }
}
