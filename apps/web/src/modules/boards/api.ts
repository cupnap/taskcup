import { useEffect, useState } from 'react';
import {
  addBoardStatusSchema, type AddBoardStatus, type BoardLane, boardEpicAssignmentSchema, boardInlineIssueSchema, boardMoveSchema, boardSystemSettingsSchema, createLocatedBoardSchema, completeSprintSchema, createBoardSchema, createSprintSchema,
  boardVersionAssignmentSchema, createVersionSchema, startSprintSchema, updateBoardSchema, updateSprintSchema,
  type Board, type BoardEpic, type BoardEpicAssignment, type BoardFilters, type BoardInlineIssue, type BoardInlineIssueResult, type BoardIssue, type BoardMove,
  type BoardMoveResult, type BoardOverview, type Project, type CreateBoard, type CreateSprint, type Sprint, type SprintStatus, type StartSprint,
  type BoardVersionAssignment, type CreateVersion, type ReleaseVersion, type UpdateBoard, type UpdateSprint, type VersionTransfer,
} from '@taskcup/shared';
import { command, get, send } from '../../client';
import { codeOf, usePages } from '../../ui/hooks';
import { projectPath } from '../issues/api';

export type BoardProject = Pick<Project, 'id' | 'actions'> & Partial<Pick<Project, 'archived' | 'features'>>;
export type BoardCardsSearch = BoardFilters & {view?: 'board' | 'backlog'; columnId?: string; sprintId?: string};
export const boardPath = (id: string) => '/boards/' + encodeURIComponent(id);
export const projectBoardsPath = (projectId: string) => projectPath(projectId) + '/boards';
const sprintPath = (boardId: string, sprintId: string) => boardPath(boardId) + '/sprints/' + encodeURIComponent(sprintId);

export function queryPath(path: string, filters: BoardCardsSearch) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (Array.isArray(value)) {
      for (const id of value) params.append(key, id);
    } else if (value !== undefined && value !== '') {
      params.set(key, String(value));
    }
  }
  if (!params.size) return path;
  params.sort();
  return path + '?' + params;
}

export function useBoardResource<T>(path: string | null, revision: number): {data?: T; error?: string} {
  const [state, setState] = useState<{path: string; data?: T; error?: string}>();
  useEffect(() => {
    if (!path) return;
    let current = true;
    void get<T>(path).then(
      (data) => {if (current) setState({path, data});},
      (error) => {if (current) setState({path, error: codeOf(error)});},
    );
    return () => {current = false;};
  }, [path, revision]);
  return state?.path === path ? state : {};
}

export function useBoardOverview(boardId: string | null | undefined, filters: BoardCardsSearch, revision: number) {
  const {mine, recent, assigneeId, epicId, versionId, label, quickFilterId, text, sprintId} = filters;
  const url = boardId ? queryPath(boardPath(boardId) + '/overview', {mine, recent, assigneeId, epicId, versionId, label, quickFilterId, text, sprintId}) : null;
  return useBoardResource<BoardOverview>(url, revision);
}

export function useBoardPages<T>(path: string | null, revision: number, pageSize?: number) {
  const result = usePages<T>(path, revision, {pageSize});
  const [previous, setPrevious] = useState<{path: string; items: T[]}>();
  const samePage = previous?.path === path ? previous : undefined;
  const restoring = !!samePage && !result.error &&
    (!result.loaded || (result.hasMore && result.items.length < samePage.items.length));
  useEffect(() => {
    if (!path || !result.loaded || result.busy || result.error) return;
    if (restoring) result.more();
    else if (samePage?.items !== result.items) setPrevious({path, items: result.items});
  }, [path, restoring, result.loaded, result.busy, result.error, result.items, result.more, samePage]);
  if (!restoring) return {...result, stale: false};
  return {...result, items: samePage.items, loaded: true, hasMore: false, stale: true};
}

export function useBoardLanes(boardId: string | null, filters: BoardFilters, revision: number) {
  const path = boardId ? queryPath(boardPath(boardId) + '/lanes', filters) : null;
  return useBoardPages<BoardLane>(path, revision, 4);
}

export function useBoardCards(boardId: string | null, search: BoardCardsSearch, revision: number) {
  const [localRevision, setLocalRevision] = useState(0);
  const page = useBoardPages<BoardIssue>(boardId ? queryPath(boardPath(boardId) + '/cards', search) : null, revision + localRevision);
  return {...page, refresh: () => setLocalRevision((value) => value + 1)};
}

export function useBoardSprints(boardId: string | null | undefined, revision: number, status?: SprintStatus) {
  const path = boardId ? boardPath(boardId) + '/sprints' : null;
  return useBoardPages<Sprint>(path && status ? path + '?status=' + status : path, revision);
}

export function useBoardEpics(boardId: string | null | undefined, revision: number) {
  return useBoardPages<BoardEpic>(boardId ? boardPath(boardId) + '/epics' : null, revision);
}

export const createBoard = (projectId: string, input: CreateBoard) =>
  send<Board>(projectBoardsPath(projectId), 'POST', createBoardSchema, input);
export const createLocatedBoard = (projectId: string, input: CreateBoard) =>
  send<Board>('/boards', 'POST', createLocatedBoardSchema, {projectId, ...input});
export const deleteBoard = (id: string, version: number) =>
  command<void>(boardPath(id) + '?version=' + version, 'DELETE');
export const boardAdminPath = '/admin/boards/settings';
export type BoardSystemSettings = {parallelSprints: boolean};
export const saveBoardSystemSettings = (input: BoardSystemSettings) =>
  send<BoardSystemSettings>(boardAdminPath, 'PATCH', boardSystemSettingsSchema, input);
export const saveBoard = (boardId: string, input: UpdateBoard) =>
  send<Board>(boardPath(boardId), 'PATCH', updateBoardSchema, input);

export const addBoardStatus = (boardId: string, input: AddBoardStatus) =>
  send<Board>(boardPath(boardId) + '/statuses', 'POST', addBoardStatusSchema, input);

export const moveBoardIssues = (boardId: string, input: BoardMove) =>
  send<BoardMoveResult>(boardPath(boardId) + '/move', 'POST', boardMoveSchema, input);
export const createBoardIssue = (boardId: string, input: BoardInlineIssue) =>
  send<BoardInlineIssueResult>(boardPath(boardId) + '/issues', 'POST', boardInlineIssueSchema, input);
export const assignBoardEpic = (boardId: string, input: BoardEpicAssignment) =>
  send<BoardMoveResult>(boardPath(boardId) + '/epic', 'POST', boardEpicAssignmentSchema, input);

export const createSprint = (boardId: string, input: CreateSprint) =>
  send<Sprint>(boardPath(boardId) + '/sprints', 'POST', createSprintSchema, input);
export const updateSprint = (boardId: string, sprintId: string, input: UpdateSprint) =>
  send<Sprint>(sprintPath(boardId, sprintId), 'PATCH', updateSprintSchema, input);
export const startSprint = (boardId: string, sprintId: string, input: StartSprint) =>
  send<Sprint>(sprintPath(boardId, sprintId) + '/start', 'POST', startSprintSchema, input);
export const deleteSprint = (boardId: string, sprintId: string) =>
  command<void>(sprintPath(boardId, sprintId), 'DELETE');
export const completeSprint = (boardId: string, sprintId: string, nextSprintId: string | null) =>
  send<Sprint>(sprintPath(boardId, sprintId) + '/complete', 'POST', completeSprintSchema, {nextSprintId});

export function useBoardVersions(projectId: string, revision: number) {
  return useBoardPages<ReleaseVersion>(projectId ? projectPath(projectId) + '/versions' : null, revision);
}

export const assignBoardVersion = (boardId: string, input: BoardVersionAssignment) =>
  send<void>(boardPath(boardId) + '/version', 'POST', boardVersionAssignmentSchema, input);

export const createProjectVersion = (projectId: string, input: CreateVersion) =>
  send<ReleaseVersion>(projectPath(projectId) + '/versions', 'POST', createVersionSchema, input);

export const createBoardRelease = (boardId: string, input: CreateVersion) =>
  send<VersionTransfer>(boardPath(boardId) + '/release', 'POST', createVersionSchema, input);
