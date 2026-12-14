import { useDeferredValue, useMemo } from 'react';
import { checkDocument, documentByteLength, documentLimits, documentTextLength, type RichDocument } from '@taskcup/shared';
import { useText } from '../../i18n';

const kilobytes = (bytes: number) => Math.ceil(bytes / 1024);

type Exceeded =
  | {limit: 'bytes'; size: number}
  | {limit: 'text'; size: number}
  | {limit: 'nodes' | 'depth' | 'table'};

export function documentLimitProblem(doc: RichDocument | undefined): Exceeded | undefined {
  if (!doc) return undefined;
  const check = checkDocument(doc);
  if (check.ok) return undefined;
  switch (check.problem.limit) {
    case 'bytes': return {limit: 'bytes', size: documentByteLength(doc)};
    case 'text': return {limit: 'text', size: documentTextLength(doc)};
    case 'nodes': case 'depth': case 'table': return {limit: check.problem.limit};
    default: return undefined;
  }
}

export function DocumentLimitNotice({doc}: {doc?: RichDocument}) {
  const {t, number} = useText();
  const deferred = useDeferredValue(doc);
  const problem = useMemo(() => documentLimitProblem(deferred), [deferred]);
  if (!problem) return null;
  const text = (() => {
    switch (problem.limit) {
      case 'bytes': return t('issues.editor.limitBytes', {size: number(kilobytes(problem.size)), limit: number(kilobytes(documentLimits.maxBytes))});
      case 'text': return t('issues.editor.limitText', {size: number(problem.size), limit: number(documentLimits.maxText)});
      case 'table': return t('issues.editor.limitTable', {columns: number(documentLimits.maxTableColumns), cells: number(documentLimits.maxTableCells)});
      case 'nodes': return t('issues.editor.limitNodes');
      case 'depth': return t('issues.editor.limitDepth');
    }
  })();
  return <p className="rt-limit" role="alert">{text}</p>;
}
