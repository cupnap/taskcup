import type {Actor} from '@taskcup/shared';
import {type AccessService,visibleDocumentIssueRows,visibleIssues,visibleSearchIssues} from '../../core';
import {projectBoardIssueRows} from './board-rows';
import type {QueryCompilationScope} from './compiler-scope';

export function queryIssueRows(access:AccessService, reader:Actor, heap?:boolean,
  omitExportBlocked=false, projectId?:string):QueryCompilationScope {
  const visible = visibleSearchIssues(access,reader,heap);
  const compact = visibleDocumentIssueRows(access,reader,heap);
  const indexed = heap===undefined ? visibleIssues(access,reader) : undefined;
  if (projectId) {
    const values = [...visible.values,projectId];
    const project = '$'+values.length+'::uuid';
    return {
      sql:projectBoardIssueRows(visible,project,undefined),values,
      projectSql:'SELECT '+project+' AS id',
      documentIssueSql:compact && projectBoardIssueRows(compact,project,undefined),
      indexedIssueSql:indexed && projectBoardIssueRows(indexed,project,undefined),
    };
  }
  // Do not expose a candidate or partition source outside the export policy.
  if (omitExportBlocked) {
    const exportable = (sql:string) =>
      `SELECT * FROM (${sql}) exportable WHERE project_id NOT IN (SELECT policy_blocked_projects('export'))`;
    return {sql:exportable(visible.sql),values:visible.values,
      documentIssueSql:compact && exportable(compact.sql),
      indexedIssueSql:indexed && exportable(indexed.sql)};
  }
  return {...visible,indexedIssueSql:indexed?.sql,documentIssueSql:compact?.sql,
    documentByIssueIds:compact?.byIssueIds,documentProjectCandidates:compact?.projectCandidates};
}
