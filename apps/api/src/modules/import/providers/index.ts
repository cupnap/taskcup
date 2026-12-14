import type {ImportJobOptions} from '@taskcup/shared';
import {invalidProvider,type Document} from './fields';
import * as json from './json';
import {convertTabular} from './tabular';
import {convertXml} from './xml';

type Provider = Exclude<ImportJobOptions['format'],'csv'|'json'>;
export type ProviderDocument = Document & {lineNumbers?: number[]};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidProvider();
  }
}

export function convertProvider(format: Provider, source: string): ProviderDocument {
  const content = source.trimStart();
  if (content[0] === '[' || content[0] === '{') {
    if (format === 'trac') throw invalidProvider();
    return {issues:json[format](parseJson(content))};
  }
  if (content[0] === '<') {
    if (format === 'bugzilla' || format === 'mantis' || format === 'redmine' || format === 'fogbugz')
      return {issues:convertXml(format,content)};
    throw invalidProvider();
  }
  if (format === 'bugzilla' || format === 'github') throw invalidProvider();
  let rows: ReturnType<typeof convertTabular>;
  try {
    rows = convertTabular(format,content);
  } catch {
    throw invalidProvider();
  }
  return {issues:rows.map(row => row.value),lineNumbers:rows.map(row => row.row)};
}
