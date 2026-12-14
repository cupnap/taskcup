import type {Pool} from 'pg';
import {seedPerfIssues} from '../src/seed-perf';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

export const planTables = ['issues', 'query_document_issue_rows', 'query_documents', 'query_issue_substrings'] as const;
const projects = [['NORTH', 80_000], ['SOUTH', 63_000], ['PORT', 42_000], ['VAULT', 15_000]] as const;

export const crossProjectQueryDataset = {
  name: 'tqlcrossproject',
  sources: [__filename, ...perfSources],
  async build(pool: Pool) {
    await disablePerfAutoAnalyze(pool, planTables);
    for (const [key, count] of projects) await seedPerfIssues(pool, key, count, {analyze: false});
  },
};
