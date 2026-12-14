import type {Actor, ProjectReport, ReportQuery} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService, Database} from '../../core';
import type {QueryService} from '../query';

export type ReportProviderContext = {
  actor: Actor;
  projectId: string;
  multiProject?: boolean;
  boardIssues?: {sql: string; values: readonly unknown[]};
  client: PoolClient;
  db: Database;
  access: AccessService;
  prepare: Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
};

type Provider = (context: ReportProviderContext, query: ReportQuery) => Promise<ProjectReport>;
const providers = new Map<ReportQuery['kind'], Provider>();

export function registerReportProvider<Kind extends ReportQuery['kind']>(
  kind: Kind,
  provider: (context: ReportProviderContext, query: Extract<ReportQuery, {kind: Kind}>) => Promise<Extract<ProjectReport, {kind: Kind}>>,
) {
  if (providers.has(kind)) throw new Error('Duplicate report provider: ' + kind);
  providers.set(kind, (context, query) => provider(context, query as Extract<ReportQuery, {kind: Kind}>));
}

export function reportProvider(kind: ReportQuery['kind']) {
  return providers.get(kind);
}
