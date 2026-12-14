import { customFieldChoices, type SiteProjectStreamHeader, type SiteProjectStreamRecord } from '@taskcup/shared';

type Payload = SiteProjectStreamRecord['data'];
type Kind = SiteProjectStreamRecord['kind'];
type CatalogueReference = 'component' | 'version';
const choices = new Set<string>(customFieldChoices);
type FieldScope = {types:Set<unknown>|null;options:Set<unknown>};
type Field = {base:FieldScope; contexts:FieldScope[]};

export class ProjectExportChanged extends Error {}

function requireReference(condition:unknown): asserts condition {
  if (!condition) throw new ProjectExportChanged();
}

function fieldScope(data:Payload):FieldScope {
  const types = data.typeIds as string[]|null|undefined;
  return {types:types?.length ? new Set(types) : types===null ? new Set() : null,
    options:new Set((data.options as {id:string}[]).map(option=>option.id))};
}

export class ProjectStreamIntegrity {
  private readonly types;
  private readonly priorities;
  private readonly statuses = new Map<string,Set<unknown>>();
  private readonly defaultStatuses:Set<unknown>;
  private readonly issues = new Map<unknown,SiteProjectStreamHeader['types'][number]>();
  private readonly pendingIssues = new Map<number,number|null>();
  private readonly catalogues = {component:new Set<string>(),version:new Set<string>()};
  private readonly catalogueNames = {component:new Set<string>(),version:new Set<string>()};
  private readonly pendingCatalogues = {component:new Set<string>(),version:new Set<string>()};
  private readonly levels = new Set<unknown>();
  private readonly resolutions = new Set<unknown>();
  private readonly missingResolutions = new Set<unknown>();
  private readonly fields = new Map<unknown,Field>();

  constructor(header:SiteProjectStreamHeader) {
    this.types = new Map(header.types.map(type=>[type.id,type]));
    this.priorities = new Set<unknown>(header.priorities.map(({id})=>id));
    this.defaultStatuses = new Set(header.workflow.workflows.find(flow=>!flow.typeIds.length)?.statusIds);
    for (const flow of header.workflow.workflows) {
      const statuses = new Set<unknown>(flow.statusIds);
      for (const type of flow.typeIds) this.statuses.set(type,statuses);
    }
  }

  record(kind:Kind,data:Payload) {
    if (Object.hasOwn(data,'issue')) requireReference(this.issues.has(data.issue));
    switch (kind) {
      case 'issue': this.issue(data); break;
      case 'link':
        if (!data.externalKey && !this.issues.has(data.target)) this.requireIssue(data.target,null);
        break;
      case 'component':
      case 'version': this.catalogue(kind,data); break;
      case 'securityLevel': this.levels.add(data.id); break;
      case 'resolution':
        this.resolutions.add(data.id);
        this.missingResolutions.delete(data.id);
        break;
      case 'componentLink': this.requireCatalogue('component',data.component); break;
      case 'versionLink': this.requireCatalogue('version',data.version); break;
      case 'fieldDefinition': this.fields.set(data.id,{base:fieldScope(data),contexts:[]}); break;
      case 'fieldContext': {
        const field = this.fields.get(data.field);
        requireReference(field && (data.typeIds as string[]).every(id=>this.types.has(id)));
        field.contexts.push(fieldScope(data));
        break;
      }
      case 'fieldValue': this.fieldValue(data); break;
    }
  }

  private issue(data:Payload) {
    const type = this.types.get(String(data.typeId));
    requireReference(type && this.priorities.has(data.priorityId) &&
      (this.statuses.get(type.id) ?? this.defaultStatuses).has(data.statusId) &&
      (!data.securityLevelId || this.levels.has(data.securityLevelId)) && !this.issues.has(data.number));
    const number = data.number as number;
    const expected = this.pendingIssues.get(number);
    requireReference(expected==null || expected===type.level);
    this.pendingIssues.delete(number);
    if (data.resolution_id && !this.resolutions.has(data.resolution_id)) this.missingResolutions.add(data.resolution_id);
    if (data.parentNumber!==null) {
      const level = type.level+1;
      const parent = this.issues.get(data.parentNumber);
      if (parent) requireReference(parent.level===level);
      else this.requireIssue(data.parentNumber,level);
    } else requireReference(type.level!==-1);
    this.issues.set(number,type);
  }

  private fieldValue(data:Payload) {
    const field = this.fields.get(data.field);
    const type = this.issues.get(data.issue);
    requireReference(field && type);
    const scope = field.contexts.find(({types})=>!types || types.has(type.id)) ?? field.base;
    requireReference(!scope.types || scope.types.has(type.id));
    const values = Array.isArray(data.value) ? data.value : [data.value];
    if (choices.has(String(data.kind))) requireReference(values.every(value=>scope.options.has(value)));
    if (data.kind==='version' || data.kind==='versions') {
      for (const value of values) this.requireCatalogue('version',value);
    }
  }

  private requireIssue(value:unknown,level:number|null) {
    requireReference(typeof value==='number');
    const pending = this.pendingIssues.get(value);
    requireReference(level===null || pending==null || pending===level);
    this.pendingIssues.set(value,level ?? pending ?? null);
  }

  private catalogue(kind:CatalogueReference,data:Payload) {
    requireReference(typeof data.id==='string');
    this.catalogues[kind].add(data.id);
    this.pendingCatalogues[kind].delete(data.id);
  }

  private requireCatalogue(kind:CatalogueReference,value:unknown) {
    requireReference(typeof value==='string');
    if (!this.catalogues[kind].has(value)) this.pendingCatalogues[kind].add(value);
  }

  catalogueName(kind:CatalogueReference,name:string) {
    // Reusing a name would make both source IDs resolve to the same destination.
    requireReference(!this.catalogueNames[kind].has(name));
    this.catalogueNames[kind].add(name);
  }

  missingIssues() {
    return this.pendingIssues.keys();
  }

  missingCatalogue(kind:CatalogueReference) {
    return this.pendingCatalogues[kind].values();
  }

  finish() {
    requireReference(!this.pendingIssues.size && !this.pendingCatalogues.component.size &&
      !this.pendingCatalogues.version.size && !this.missingResolutions.size);
  }
}
