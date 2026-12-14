import {createHash} from 'node:crypto';
import {readCsv,type CsvSource} from '../csv';
import {bracketList,dateOnly,embeddedList,invalidProvider,notes,object,present,reference,seconds,split,text,timestamp,url,values,type Row} from './fields';

type Header = {
  first: (...names: string[]) => string | undefined;
  all: (name: string) => string[];
};
type TabularOptions = {
  titleHeaders: string[];
  convert: (fields: Header) => Row;
};
export type TabularProvider = 'asana'|'clickup'|'monday'|'trac'|'pivotal'|'mantis'|'redmine'|'trello'|'fogbugz';

const headerKey = (value: string) => value.trim().toLowerCase().replace(/^#$/u,'id').replace(/[\s_-]+/gu,' ');

function table({columns,rows}:CsvSource, titleHeaders: string[]) {
  const positions = new Map<string,number[]>();
  for (const [index,value] of columns.entries()) {
    const key = headerKey(value);
    const indexes = positions.get(key);
    if (indexes) indexes.push(index);
    else positions.set(key,[index]);
  }
  if (!titleHeaders.some(header => positions.has(headerKey(header)))) throw invalidProvider();
  return rows.map(({cells,malformed,row}) => {
    const fields = (name: string) => (positions.get(headerKey(name)) ?? []).flatMap(index => text(cells[index]) ?? []);
    const first = (...names: string[]) => {
      for (const name of names) {
        const value = fields(name)[0];
        if (value !== undefined) return value;
      }
    };
    return {row,fields:malformed || cells.length !== columns.length ? undefined : {first,all:fields}};
  });
}

function singleton(value: unknown) {
  return values([value],text);
}

function pointValue(input: unknown) {
  const value = reference(input);
  if (!value || !/^\d+(?:\.\d+)?$/u.test(value) || !Number.isFinite(Number(value))) return;
  return Number(value);
}

function asana({first}: Header): Row {
  return {
    title:first('name','task name'),sourceId:reference(first('task id','gid','id')),description:first('notes','description'),
    parent:reference(first('parent task id','parent task')),status:first('section/column','section','status'),
    assignee:first('assignee email','assignee'),dueDate:dateOnly(first('due date')),labels:split(first('tags')),
  };
}

function clickup({first}: Header): Row {
  const attachments = embeddedList(first('attachments'));
  const commentCell = first('comments');
  const comments = notes(embeddedList(commentCell),comment => ({
    body:text(comment.comment_text ?? comment.text),author:text(comment.user_email) ?? text(comment.username),
    createdAt:timestamp(comment.date),
  }));
  return {
    title:first('task name'),sourceId:reference(first('task id','task custom id')),description:first('task content','task description'),
    type:first('task type'),parent:reference(first('parent id')),status:first('status'),priority:first('priority'),
    assignee:bracketList(first('assignees','assignee'))[0],labels:bracketList(first('tags')),
    dueDate:dateOnly(first('due date','due date text')),originalEstimate:seconds(first('time estimated'),'milliseconds'),
    comments,attachments:values(attachments,attachment => url(object(attachment).url)),
  };
}

export function mondayFields(first: Header['first']): Row {
  return {
    sourceId:reference(first('item id','id')),title:first('name','item name','item'),description:first('description','long text'),
    status:first('status'),priority:first('priority'),assignee:first('person email','person','people','assignee'),
    dueDate:dateOnly(first('due date','date')),labels:split(first('tags','labels')),
  };
}

function trac({first}: Header): Row {
  return {
    title:first('summary'),sourceId:reference(first('ticket','id'))?.replace(/^#/u,''),
    description:first('description'),type:first('type'),status:first('status'),priority:first('priority'),
    assignee:first('owner'),reporter:first('reporter'),labels:split(first('keywords'),/[,;\s]+/u),
    components:singleton(first('component')),versions:values([first('milestone'),first('version')],text),
  };
}

function pivotal({first,all}: Header): Row {
  return {
    sourceId:reference(first('id','story id')),title:first('title'),description:first('description'),type:first('type','story type'),
    status:first('current state'),priority:first('priority'),assignee:first('owned by'),reporter:first('requested by'),
    storyPoints:pointValue(first('estimate')),dueDate:dateOnly(first('deadline')),labels:split(first('labels')),
    comments:all('comment').map(body => ({body})),
  };
}

function mantis({first}: Header): Row {
  return {
    sourceId:reference(first('id','issue id')),title:first('summary'),description:first('description'),
    reporter:first('reporter','reporter id'),assignee:first('assigned to','handler','handler id'),
    status:first('status'),priority:first('priority'),components:singleton(first('category','category id')),
    versions:values([first('fixed in version'),first('version')],text),
  };
}

function redmine({first}: Header): Row {
  return {
    sourceId:reference(first('id'))?.replace(/^#/u,''),title:first('subject'),description:first('description'),
    type:first('tracker'),status:first('status'),priority:first('priority'),reporter:first('author'),assignee:first('assignee'),
    parent:reference(first('parent task'))?.replace(/^#/u,''),dueDate:dateOnly(first('due date')),
    originalEstimate:seconds(first('estimated time','estimated hours'),'hours'),
    components:singleton(first('category')),versions:singleton(first('target version')),
  };
}

function trello({first}: Header): Row {
  return {
    sourceId:reference(first('card id','id')) ?? url(first('card url','url')),title:first('card name','card title','title'),
    description:first('card description','description'),status:first('list name','list'),
    dueDate:dateOnly(first('due date','due')),assignee:split(first('members'))[0],labels:split(first('labels')),
  };
}

function fogbugz({first}: Header): Row {
  return {
    sourceId:reference(first('ixbug','case','case id')),title:first('stitle','title'),status:first('sstatus','status'),
    assignee:first('spersonassignedto','assigned to'),reporter:first('spersonopenedby','opened by'),
    priority:first('spriority','priority'),dueDate:dateOnly(first('dtdue','due date')),components:singleton(first('sarea','area')),
    labels:split(first('tags')),
  };
}

const options: Record<TabularProvider,TabularOptions> = {
  asana:{titleHeaders:['name','task name'],convert:asana},
  clickup:{titleHeaders:['task name'],convert:clickup},
  monday:{titleHeaders:['name','item name','item'],convert:({first}) => mondayFields(first)},
  trac:{titleHeaders:['summary'],convert:trac},
  pivotal:{titleHeaders:['title'],convert:pivotal},
  mantis:{titleHeaders:['summary'],convert:mantis},
  redmine:{titleHeaders:['subject'],convert:redmine},
  trello:{titleHeaders:['card name','card title','title'],convert:trello},
  fogbugz:{titleHeaders:['stitle','title'],convert:fogbugz},
};

export function convertTabular(format: TabularProvider, source: string) {
  const firstLine = source.split(/[\r\n]/u,1)[0] ?? '';
  const delimiter = format==='trac' && firstLine.includes('\t') ? '\t' : ',';
  const records = convertTabularPage(format,readCsv(source,delimiter,true),
    'file:'+createHash('sha256').update(source).digest('hex'));
  if (format==='asana') resolveAsanaParents(records.map(record => record.value));
  return records;
}

export function convertTabularPage(format:TabularProvider, source:CsvSource, namespace:string) {
  const {titleHeaders,convert} = options[format];
  const rows = table(source,titleHeaders);
  const records = rows.map(({row,fields}) => ({row,value:fields ? present(convert(fields)) : {}}));
  if (format === 'monday') {
    return records.flatMap((record,index) => {
      const subitems = split(rows[index]?.fields?.first('subitems'));
      if (!subitems.length || !record.value.title) return [record];
      if (typeof record.value.sourceId !== 'string') {
        record.value.sourceId = namespace+':'+record.row;
      }
      const sourceId = record.value.sourceId as string;
      return [record,...subitems.map((title,index) => ({
        row:record.row,value:{title,sourceId:sourceId+':'+(index+1),parent:sourceId},
      }))];
    });
  }
  return records;
}

function resolveAsanaParents(rows: Row[]) {
  const ids = new Set<string>();
  const names = new Map<string,string|null>();
  for (const {title,sourceId} of rows) {
    if (typeof title !== 'string' || typeof sourceId !== 'string') continue;
    ids.add(sourceId);
    names.set(title,names.has(title) ? null : sourceId);
  }
  for (const row of rows) {
    if (typeof row.parent !== 'string' || ids.has(row.parent)) continue;
    row.parent = names.get(row.parent) ?? row.parent;
  }
}
