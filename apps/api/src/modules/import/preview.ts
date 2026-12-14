import {
  createProjectSchema, emailSchema, importNameSchema, importProjectFields, issueKeySchema, importRepeatableFields, importSystemFields,
  type ImportField, type ImportMapping, type ImportPreview, type ImportPreviewRequest, type ImportProblem, type ImportJobOptions,
} from '@taskcup/shared';
import {ApiError, parse} from '../../core/errors';
import {readCsv,type CsvSource} from './csv';
import {normalizeImportJson} from './json-format';
import {
  entries, link, person, projectDocument, projectIssue, rowObject, sourceRef, systemIssue, timestamp, type ImportItem, type Row,
} from './preview-schemas';
import {systemSections} from './preview-system';

export type {ImportItem} from './preview-schemas';
const projectFields = new Set<string>(importProjectFields);
const knownFields = new Set<string>(importSystemFields);
const multi = new Set<string>(importRepeatableFields);
const mismatch = () => new ApiError(400,'IMPORT_MAPPING_MISMATCH','The mapping does not match the CSV header or delimiter');
export type ImportReferences = {
  people:Set<string>;
  projects:Set<string>;
  catalogues?:Map<string|null,Map<ImportField,Set<string>>>;
};
type Prepared = {
  report:ImportPreview; items:ImportItem[];
  sourceValues:{index:number;values:string[];truncated:boolean}[];
  problems:ImportProblem[];
};
type Input = {
  format:'csv'|'json';content?:string;delimiter?:string;mapping?:ImportMapping;document?:unknown;lineNumbers?:number[];
  csvSource?:CsvSource; preparation?:ImportPreparation; rowOffset?:number; normalized?:boolean;
  sectionOffset?:number; deferLinks?:boolean; fileProjects?:Set<string>;
};

type CatalogueCounts = {projects:Set<string>;components:Set<string>;versions:Set<string>};
export class ImportPreparation {
  readonly ids = new Map<string,number|number[]>();
  readonly parents = new Map<number,string>();
  readonly filePeople = new Set<string>();
  readonly catalogue:CatalogueCounts = {projects:new Set(),components:new Set(),versions:new Set()};
  private readonly distinct = new Map<number,Set<string>>();
  private readonly truncated = new Set<number>();
  private remaining = 20_000;

  observe(index:number,value:string) {
    if (!value.trim()) return;
    let values = this.distinct.get(index);
    if (!values) this.distinct.set(index,values = new Set());
    if (values.has(value)) return;
    if (values.size < 100 && value.length <= 1000 && value.length <= this.remaining && !/[\0\p{Cs}]/u.test(value)) {
      values.add(value);
      this.remaining -= value.length;
    } else this.truncated.add(index);
  }

  columns(columns:readonly string[]) {
    return columns.map((_,index) => ({
      index,values:[...this.distinct.get(index) ?? []],truncated:this.truncated.has(index),
    }));
  }

  values(source:CsvSource) {
    for (const entry of source.rows) {
      if (entry.malformed) continue;
      for (const [index,value] of entry.cells.entries()) {
        if (index < source.columns.length) this.observe(index,value);
      }
    }
    return this.columns(source.columns);
  }
}

export function assertImportMapping(mapping: ImportMapping, system: boolean) {
  if (!system && mapping.columns.some(column => !projectFields.has(column.field)))
    throw new ApiError(400,'IMPORT_MAPPING_SCOPE','The mapping contains fields reserved for system imports');
}

function json(content: string): unknown {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const char of content) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > 32) throw new ApiError(400,'IMPORT_INVALID_JSON','Import JSON is nested too deeply');
    } else if (char === '}' || char === ']') depth--;
  }
  try {
    return JSON.parse(content.replace(/^\uFEFF/u,'')) as unknown;
  } catch {
    throw new ApiError(400,'IMPORT_INVALID_JSON','Invalid JSON file');
  }
}

function dateValue(value: string, format: ImportJobOptions['dateFormat']): string {
  if (format === 'iso' || format === 'yyyy-MM-dd') return value;
  const separator = format.includes('.') ? '.' : '/';
  const parts = value.trim().split(separator);
  if (parts.length !== 3) return value;
  const [first,second,year] = parts as [string,string,string];
  const [day,month] = format.startsWith('dd') ? [first,second] : [second,first];
  return /^\d{4}$/u.test(year) && /^\d{1,2}$/u.test(month) && /^\d{1,2}$/u.test(day)
    ? year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0') : value;
}
function projectedCell(field: ImportField, value: string, format: ImportJobOptions['dateFormat']): unknown {
  if (field === 'dueDate') return dateValue(value,format);
  if (field === 'storyPoints') return Number(value);
  if ((field === 'originalEstimate' || field === 'remainingEstimate') && /^\d+$/u.test(value.trim())) return Number(value);
  if (field === 'links' && !value.trimStart().startsWith('{')) return {target:value,type:'relates'};
  if (field === 'comments') {
    const [time,author,...body] = value.split(';');
    const createdAt = time && importDateTime(time,format);
    return createdAt && author && body.length ? {body:body.join(';'),author,createdAt} : {body:value};
  }
  if (field === 'attachments' && !/^https?:\/\//iu.test(value)) {
    const parts = value.split(';');
    if (parts.length >= 4) return {name:parts[2],uri:parts.slice(3).join(';')};
  }
  if (field === 'worklogs' && !value.trimStart().startsWith('{')) {
    const [time,author,seconds,...comment] = value.split(';');
    return {startedAt:time && importDateTime(time,format),author,seconds:Number(seconds),comment:comment.join(';')};
  }
  if (field !== 'worklogs' && field !== 'links' && field !== 'customFields') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function importDateTime(value:string,format:ImportJobOptions['dateFormat']) {
  const native = timestamp.safeParse(value);
  if (native.success) return native.data;
  const [date,time] = value.trim().split(' ');
  if (!date || !time || !/^\d{1,2}:\d{2}(?::\d{2})?$/u.test(time)) return;
  const [hours,minutes,seconds='00'] = time.split(':') as [string,string,string?];
  const candidate = dateValue(date,format)+'T'+hours.padStart(2,'0')+':'+minutes+':'+seconds+'Z';
  const converted = timestamp.safeParse(candidate);
  return converted.success ? converted.data : undefined;
}

function csvRows(mapping: ImportMapping, {columns, rows}: ReturnType<typeof readCsv>, problem: (entry:ImportProblem)=>void, dateFormat:ImportJobOptions['dateFormat']): Row[] {
  if (mapping.columns.some(column => columns[column.index] !== column.header)) throw mismatch();
  const assignments = mapping.columns.map(column => ({...column, values:new Map(column.values?.map(({from,to}) => [from,to]))}));
  return rows.flatMap(({row,cells,malformed}) => {
    if (malformed) {
      problem({row,code:'INVALID_CSV_ROW'});
      return [];
    }
    if (cells.length !== columns.length) {
      problem({row,code:'COLUMN_COUNT'});
      return [];
    }
    const value: Record<string,unknown> = {};
    for (const assignment of assignments) {
      const {field,index,values} = assignment;
      const original = cells[index]!;
      const cell = values.get(original) ?? original;
      if (!cell.trim()) continue;
      const target = projectedCell(field,cell,dateFormat);
      if (multi.has(field)) {
        const previous = value[field];
        if (Array.isArray(previous)) previous.push(target);
        else value[field] = [target];
      } else value[field] = target;
    }
    return [{row,value}];
  });
}

function countCsvCatalogue(issues: Row[], entities: ImportPreview['entities'],counts?:CatalogueCounts) {
  const {projects,components,versions} = counts ?? {projects:new Set<string>(),components:new Set<string>(),versions:new Set<string>()};
  for (const {value} of issues) {
    const row = rowObject.safeParse(value);
    if (!row.success) continue;
    const project = createProjectSchema.shape.key.safeParse(row.data.projectKey);
    if (!project.success) continue;
    projects.add(project.data);
    for (const [field, entries] of [['components',components],['versions',versions],['fixVersions',versions]] as const) {
      const names = row.data[field];
      if (!Array.isArray(names)) continue;
      for (const name of names) {
        const parsed = importNameSchema.safeParse(name);
        if (parsed.success) entries.add(JSON.stringify([project.data,parsed.data.toLowerCase()]));
      }
    }
  }
  Object.assign(entities,{projects:projects.size,components:components.size,versions:versions.size});
}

function mapProviderFields(issues:Row[],system:boolean,job:ImportJobOptions,sample=new ImportPreparation()) {
  const columns = system ? [...importSystemFields] : [...importProjectFields];
  const selected = job.mapping?.columns.map(column => ({
    ...column, replacements:new Map(column.values?.map(({from,to}) => [from,to])),
  }));
  if (selected?.some(({index,header}) => columns[index] !== header)) throw mismatch();
  for (const entry of issues) {
    const result = rowObject.safeParse(entry.value);
    if (!result.success) continue;
    const original = result.data;
    for (const [index,column] of columns.entries()) {
      const source = original[column];
      for (const value of Array.isArray(source) ? source : [source]) {
        if (typeof value === 'string' || typeof value === 'number') sample.observe(index,String(value));
      }
    }
    if (!selected) continue;
    const mapped:Record<string,unknown> = {};
    for (const {header,field,replacements} of selected) {
      const source = original[header];
      if (source === undefined) continue;
      const values = Array.isArray(source) ? source : [source];
      const targets = values.flatMap(value => {
        if (value == null) return header === field ? [value] as unknown[] : [];
        const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
        const replacement = replacements.get(text);
        if (replacement === undefined && header === field) return [value] as unknown[];
        const cell = replacement ?? text;
        return cell.trim() ? [projectedCell(field,cell,job.dateFormat)] : [];
      });
      if (!targets.length) continue;
      if (multi.has(field)) {
        const previous = mapped[field];
        mapped[field] = Array.isArray(previous) ? [...previous,...targets] : targets;
      } else if (targets.length === 1) mapped[field] = targets[0];
      else mapped[field] = targets;
    }
    for (const field of ['sourceId','projectKey','projectName'] as const) {
      if (mapped[field] === undefined && original[field] !== undefined) mapped[field] = original[field];
    }
    entry.value = mapped;
  }
  return {columns,values:sample.columns(columns)};
}

function knownField(value: unknown): ImportField | undefined {
  return typeof value === 'string' && knownFields.has(value) ? value as ImportField : undefined;
}

export function checkIssueReferences(references: Map<string,number|number[]>, parents: Map<number,string>,
  problem: (entry:ImportProblem)=>void, tolerant:boolean) {
  for (const matches of references.values()) {
    if (Array.isArray(matches)) for (const row of matches) problem({row,field:'sourceId',code:'DUPLICATE_REFERENCE'});
  }
  const edges = new Map<number,number>();
  for (const [row,parent] of parents) {
    const match = references.get(parent);
    if (typeof match === 'number') edges.set(row,match);
    else if (!tolerant || match || !issueKeySchema.safeParse(parent).success)
      problem({row,field:'parent',code:tolerant && Array.isArray(match) ? 'AMBIGUOUS_REFERENCE' : 'UNKNOWN_REFERENCE'});
  }
  const sorted: number[] = [];
  const done = new Set<number>();
  for (const row of edges.keys()) {
    const path = new Map<number,number>();
    let next: number | undefined = row;
    while (next !== undefined && !done.has(next) && !path.has(next)) {
      path.set(next,path.size);
      next = edges.get(next);
    }
    const start = next === undefined ? undefined : path.get(next);
    for (const [visited,index] of [...path].reverse()) {
      sorted.push(visited);
      done.add(visited);
      if (start !== undefined && index >= start) problem({row:visited,field:'parent',code:'CIRCULAR_REFERENCE'});
    }
  }
  return sorted;
}

export function previewImport(request:ImportPreviewRequest,system:boolean,references:ImportReferences):ImportPreview {
  return prepareImport(request,system,references).report;
}

export function prepareImport(request:Input, system:boolean, context:ImportReferences, job?:ImportJobOptions):Prepared {
  const report: ImportPreview = {
    columns:[], total:0, valid:null, problemCount:0, problems:[],
    entities:{projects:0,users:0,components:0,versions:0,links:0,comments:0,worklogs:0},
  };
  const invalidRows = new Set<number>();
  const problems: ImportProblem[] = [];
  const displayRow = (row:number) => request.lineNumbers?.[row-1-(request.rowOffset ?? 0)] ?? row;
  function problem(entry: ImportProblem) {
    problems.push(entry.section ? entry : {...entry,row:displayRow(entry.row)});
    if (!entry.section) invalidRows.add(entry.row);
  }
  const items:ImportItem[] = [];
  const issueItems = new Map<number,Extract<ImportItem,{kind:'issue'}>>();
  const sourceValues:Prepared['sourceValues'] = [];
  const fileProjects = request.fileProjects ?? new Set<string>();
  const filePeople = request.preparation?.filePeople ?? new Set<string>();
  const provider = request.normalized || job && job.format !== 'csv' && job.format !== 'json';
  let issues: Row[];
  let links: Row[] = [];
  if (request.format === 'csv') {
    const {mapping} = request;
    const delimiter = request.delimiter ?? mapping?.delimiter ?? ',';
    if (mapping) {
      assertImportMapping(mapping,system);
      if (mapping.delimiter !== delimiter) throw mismatch();
    }
    const source = request.csvSource ?? readCsv(request.content ?? '',delimiter,Boolean(job));
    report.columns = source.columns;
    report.total = source.rows.length;
    if (job && !mapping) sourceValues.push(...(request.preparation ?? new ImportPreparation()).values(source));
    if (!mapping) {
      for (const entry of source.rows) if (entry.malformed) problem({row:entry.row,code:'INVALID_CSV_ROW'});
      report.problems = problems.slice(0,100);
      report.problemCount = problems.length;
      return {report,items,sourceValues,problems};
    }
    issues = csvRows(mapping,source,problem,job?.dateFormat ?? 'iso');
    if (system) countCsvCatalogue(issues,report.entities,request.preparation?.catalogue);
  } else {
    const decoded = request.document ?? json(request.content ?? '');
    const document = job && !provider ? normalizeImportJson(decoded) : decoded;
    if (!system) issues = entries(parse(projectDocument,document).issues,request.rowOffset);
    else ({issues,links} = systemSections(document,decoded,{sectionOffset:request.sectionOffset,rowOffset:request.rowOffset,
      report,job,people:context.people,filePeople,fileProjects,items,problem}));
    report.total = issues.length;
    if (provider && job) {
      const mapped = mapProviderFields(issues,system,job,request.preparation);
      report.columns = mapped.columns;
      sourceValues.push(...mapped.values);
    }
  }

  const references = request.preparation?.ids ?? new Map<string,number|number[]>();
  const parents = request.preparation?.parents ?? new Map<number,string>();
  for (const entry of issues) {
    const {row,value} = entry;
    const object = rowObject.safeParse(value);
    const date = object.success && typeof object.data.dueDate === 'string' && job && request.format === 'json'
      ? dateValue(object.data.dueDate,job.dateFormat) : undefined;
    const input = object.success && (date !== undefined || provider) ? {...object.data} : value;
    if (object.success && input && typeof input === 'object') {
      if (date !== undefined) (input as Record<string,unknown>).dueDate = date;
      if (provider && !system) delete (input as Record<string,unknown>).reporter;
    }
    const parsed = (system ? systemIssue : projectIssue).safeParse(input);
    if (parsed.success) issueItems.set(row,{kind:'issue',row,issue:parsed.data});
    if (!parsed.success) {
      const fields = new Set(parsed.error.issues.map(issue => knownField(issue.path[0])));
      for (const field of fields) problem({row,field,code:'INVALID_FIELD'});
    }
    if (!object.success) continue;
    const {sourceId,parent,comments,worklogs,assignee,reporter,projectKey,projectName} = object.data;
    for (const [field,reference] of [['assignee',assignee],['reporter',reporter]] as const) {
      if (reference == null) continue;
      const selected = sourceRef.safeParse(reference);
      if (selected.success && !context.people.has(selected.data.toLowerCase()) && !filePeople.has(selected.data.toLowerCase())) {
        const newEmail = emailSchema.safeParse(selected.data);
        if (system && job?.createUsers && request.format === 'csv' && newEmail.success) {
          const email = newEmail.data;
          const name = email.split('@')[0]!.slice(0,120);
          const account = person.safeParse({email,name});
          if (account.success) {
            filePeople.add(email);
            items.push({row,kind:'user',person:account.data});
            report.entities.users++;
            continue;
          }
        }
        if (!provider) problem({row,field,code:'UNKNOWN_REFERENCE'});
      }
    }
    const key = system ? createProjectSchema.shape.key.safeParse(projectKey) : undefined;
    if (key?.success && !context.projects.has(key.data) && !fileProjects.has(key.data) &&
        !importNameSchema.safeParse(projectName).success) problem({row,field:'projectKey',code:'UNKNOWN_REFERENCE'});
    if (Array.isArray(comments)) report.entities.comments += comments.length;
    if (Array.isArray(worklogs)) report.entities.worklogs += worklogs.length;
    const id = sourceId === undefined ? undefined : sourceRef.safeParse(sourceId);
    if (id?.success) {
      const matches = references.get(id.data);
      if (Array.isArray(matches)) matches.push(row);
      else references.set(id.data,matches === undefined ? row : [matches,row]);
    }
    const parentId = parent === undefined ? undefined : sourceRef.safeParse(parent);
    if (parentId?.success) parents.set(row,parentId.data);
    const catalogue = context.catalogues?.get(system ? key?.success ? key.data : '' : null);
    if (catalogue && !provider) for (const [field,values] of catalogue) {
      const source = object.data[field];
      if (source == null) continue;
      const selected = (Array.isArray(source) ? source : [source]).map(value => sourceRef.safeParse(value));
      if (selected.some(value => value.success && !values.has(value.data.toLowerCase())))
        problem({row,field,code:'UNKNOWN_REFERENCE'});
    }
  }
  const sorted = request.preparation ? [] : checkIssueReferences(references,parents,problem,Boolean(job));
  for (const {row,value} of links) {
    const parsed = link.safeParse(value);
    if (!parsed.success || parsed.data.from === parsed.data.to) problem({row,section:'links',code:'INVALID_FIELD'});
    else if (!request.deferLinks && [parsed.data.from,parsed.data.to].some(id => typeof references.get(id) !== 'number'))
      problem({row,section:'links',code:'UNKNOWN_REFERENCE'});
    else items.push({row,kind:'link',link:parsed.data});
  }
  report.valid = report.total - invalidRows.size;
  const order = {issues:0,projects:1,users:2,links:3};
  report.problemCount = problems.length;
  problems.sort((left,right) =>
    order[left.section ?? 'issues'] - order[right.section ?? 'issues'] || left.row - right.row,
  );
  report.problems = problems.slice(0,100);
  const display = request.lineNumbers ? displayRow : undefined;
  return {report,items:orderedItems(items,[...new Set([...sorted,...issueItems.keys()])],issueItems,invalidRows,display),sourceValues,problems};
}

// Catalogue rows first, then valid work items parents first, then their links and attachments.
function orderedItems(items:readonly ImportItem[],rows:readonly number[],issueItems:ReadonlyMap<number,Extract<ImportItem,{kind:'issue'}>>,
  invalidRows:ReadonlySet<number>,displayRow?:(row:number)=>number) {
  const linked:ImportItem[] = items.filter(item => item.kind === 'link');
  const files:ImportItem[] = [];
  const prepared:ImportItem[] = items.filter(item => item.kind !== 'link');
  for (const row of rows) {
    const item = issueItems.get(row);
    if (item && !invalidRows.has(row)) {
      const display = displayRow ? {displayRow:displayRow(row)} : {};
      prepared.push({...item,...display});
      for (const link of item.issue.links ?? []) linked.push({kind:'issueLink',row,link,...display});
      for (const file of item.issue.attachments ?? []) files.push({kind:'attachment',row,file,...display});
    }
  }
  prepared.push(...linked,...files);
  return prepared;
}
