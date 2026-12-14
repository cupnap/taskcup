import {command, RequestError} from '../../client';
import {issuePage, issuePath, projectPath} from '../issues/api';

export const operationsPath = (projectId: string) => projectPath(projectId) + '/issue-ops';
export const statePage = (projectId: string, state: 'archive' | 'trash') => `${projectPath(projectId)}/issues/${state}`;
export const issueLink = (key: string) => new URL(issuePage(key), window.location.origin).href;
export const restoreIssue = (key: string, state: 'archive' | 'trash') =>
  command<void>(issuePath(key) + '/restore-' + state);
export const purgeIssue = (key: string) => command<void>(issuePath(key) + '/purge-trash', 'POST', {confirm:true});
export const cancelArchiveJob = (jobPath: string) => command(jobPath + '/cancel');

export type StoredIssue = {id: string; key: string; title: string; projectId: string; since: string};
export type DescriptionTemplate = {typeId: string; description: string};

export async function copyIssueText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const previous = document.activeElement;
    const input = document.createElement('textarea');
    input.className = 'ops-copy-buffer';
    input.setAttribute('readonly', '');
    input.value = value;
    (document.querySelector('dialog[open]') ?? document.body).appendChild(input);
    input.select();
    try {
      if (!document.execCommand('copy')) throw new RequestError('ISSUE_OPS_CLIPBOARD',400);
    } finally {
      input.remove();
      if (previous instanceof HTMLElement) previous.focus();
    }
  }
}
