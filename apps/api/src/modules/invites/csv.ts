import {ApiError} from '../../core';

const invalidCsv = () => new ApiError(400,'INVALID_INPUT','Use a CSV with name and email columns, up to 250 people');

type Record = {line:number; fields:string[]};
const maxRows = 250;

function records(content: string) {
  const text = content.replace(/^\uFEFF/,'').replaceAll('\r\n','\n').replaceAll('\r','\n');
  const rows: Record[] = [];
  let line = 1;
  let firstLine = 1;
  let fields: string[] = [];
  let field = '';
  let state: 'value'|'quoted'|'closed' = 'value';
  function fieldEnd() {
    fields.push(field);
    field = '';
    state = 'value';
  }
  function recordEnd() {
    fieldEnd();
    if (fields.length > 1 || fields[0]?.trim()) {
      rows.push({line:firstLine,fields});
      if (rows.length > maxRows+1) throw invalidCsv();
    }
    fields = [];
    firstLine = line+1;
  }
  for (let position=0; position<text.length; position++) {
    const character = text[position]!;
    if (state === 'quoted') {
      if (character === '"' && text[position+1] === '"') {
        ++position;
        field += '"';
      } else if (character === '"') state = 'closed';
      else field += character;
    } else if (character === ',') fieldEnd();
    else if (character === '\n') recordEnd();
    else if (state === 'closed') throw invalidCsv();
    else if (character === '"') {
      if (field.length > 0) throw invalidCsv();
      state = 'quoted';
    } else field += character;
    if (character === '\n') ++line;
  }
  if (state === 'quoted') throw invalidCsv();
  recordEnd();
  return rows;
}

export function invitationRows(content: string) {
  const [header,...rows] = records(content);
  const columns = header?.fields.map(value=>value.trim().toLowerCase()) ?? [];
  const name = columns.indexOf('name');
  const email = columns.indexOf('email');
  if (columns.length !== 2 || name < 0 || email < 0 || !rows.length) throw invalidCsv();
  return rows.map(({line,fields})=>({row:line,input:fields.length === 2 ? {name:fields[name],email:fields[email]} : null}));
}
