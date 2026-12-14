import {Inject, Injectable} from '@nestjs/common';
import {componentCreateSchema,createVersionSchema,idSchema,type Actor} from '@taskcup/shared';
import {AccessService,ApiError,parse,type Transaction} from '../../core';
import {Components} from '../components';
import {AccountLinks} from '../invites';
import {Roster} from '../members';
import {Projects} from '../projects';
import {Releases} from '../releases';
import {ImportJobs,type JobRow} from './jobs';
import type {ImportItem} from './preview';
import {importPeople,personReferences} from './references';
import {inImportField} from './row-errors';

type ImportedIssue = Extract<ImportItem,{kind:'issue'}>['issue'];
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const denied = () => new ApiError(403,'FORBIDDEN','Permission denied');
export const stringKey = (value:string) => value.toLowerCase();

// Projects, components, versions, people and role grants an import refers to or creates, and field values found by name.
@Injectable()
export class ImportCatalogue {
  constructor(
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(ImportJobs) private readonly jobs:ImportJobs,
    @Inject(Projects) private readonly projects:Projects,
    @Inject(Components) private readonly components:Components,
    @Inject(Releases) private readonly releases:Releases,
    @Inject(AccountLinks) private readonly accounts:AccountLinks,
    @Inject(Roster) private readonly roster:Roster,
  ) {}

  async batchComponents(tx:Transaction,projectId:string,values:string[]) {
    const refs = [...new Set(values)];
    if (!refs.length) return new Map<string,string>();
    const {rows} = await tx.client.query<{id:string;reference:string}>(
      `SELECT DISTINCT ON (wanted.reference) wanted.reference,c.id
       FROM unnest($2::text[],$3::uuid[]) AS wanted(reference,id)
       JOIN project_components c ON c.project_id=$1 AND (c.id=wanted.id OR lower(c.name)=lower(wanted.reference))
       ORDER BY wanted.reference,(c.id=wanted.id) DESC NULLS LAST,c.id`,
      [projectId,refs,refs.map(value => idSchema.safeParse(value).success ? value : null)],
    );
    return new Map(rows.map(({id,reference}) => [reference,id]));
  }

  async project(tx:Transaction,actor:Actor,key:string,name?:string,description?:string) {
    const {rows:[before]} = await tx.client.query<{id:string}>('SELECT id FROM projects WHERE key=$1',[key]);
    if (before) {
      await this.jobs.requireWrite(actor,before.id,tx.client);
      return before.id;
    }
    if (!name) throw missing();
    if (!await this.access.can(actor,'project.create',{},tx.client,'write')) throw denied();
    return (await this.projects.create(actor,{key,name,description})).id;
  }

  async projectCatalogue(tx:Transaction,actor:Actor,project:Extract<ImportItem,{kind:'project'}>['project']) {
    const projectId = await this.project(tx,actor,project.key,project.name,project.description);
    for (const entry of project.components ?? []) {
      const input = parse(componentCreateSchema,entry);
      if (!await this.catalogueId(tx,'project_components',projectId,input.name))
        await this.components.create(actor,projectId,input);
    }
    for (const entry of project.versions ?? []) {
      const input = parse(createVersionSchema,entry);
      if (!await this.catalogueId(tx,'release_versions',projectId,input.name))
        await this.releases.create(actor,projectId,input);
    }
  }

  async person(tx:Transaction,actor:Actor,job:JobRow,person:{email:string;name:string}) {
    const settings = await this.jobs.settings(tx.client);
    if (!settings.allowUserCreation || !job.options.createUsers || job.project_id ||
        !await this.access.can(actor,'admin.users.manage',{},tx.client,'write')) throw denied();
    await this.accounts.importPending(tx,actor,person);
  }

  async grant(tx:Transaction,actor:Actor,job:JobRow,item:Extract<ImportItem,{kind:'role'}>) {
    const settings = await this.jobs.settings(tx.client);
    if (job.project_id || !job.options.grantProjectRoles || !settings.allowProjectRoleGrants) throw denied();
    const projectId = await this.project(tx,actor,item.projectKey);
    const userId = await this.resolvePerson(tx,actor,null,item.grant.user);
    if (!userId) throw missing();
    await this.roster.upsert(actor,projectId,userId,item.grant.role,true);
  }

  private async catalogueId(tx:Transaction,table:'project_components'|'release_versions',projectId:string,name:string) {
    const {rows:[value]} = await tx.client.query<{id:string}>(
      `SELECT id FROM ${table} WHERE project_id=$1 AND (lower(name)=lower($2) OR id=$3)`,
      [projectId,name,idSchema.safeParse(name).success ? name : null],
    );
    return value?.id;
  }

  async lookup(tx:Transaction,table:'issue_types'|'issue_statuses'|'project_issue_priorities',
    projectId:string,value:string|undefined,provider:boolean) {
    if (value === undefined) return;
    const extra = table === 'issue_types' ? 'AND available' : table === 'issue_statuses' ? 'AND NOT retiring' : '';
    const uuid = idSchema.safeParse(value);
    const {rows:[result]} = await tx.client.query<{id:string}>(
      `SELECT id FROM ${table} WHERE project_id=$1 AND
        (id=$2 OR lower(name)=lower($3)${table === 'issue_types' ? ' OR catalogue_id=$2' : ''}) ${extra} ORDER BY id LIMIT 1`,
      [projectId,uuid.success ? uuid.data : null,value],
    );
    if (!result && !provider) throw missing();
    return result?.id;
  }

  async resolvePerson(tx:Transaction,actor:Actor,projectId:string|null,reference:string) {
    return personReferences(await importPeople(this.access,tx.client,actor,projectId,reference)).get(stringKey(reference));
  }

  async extensionFields(tx:Transaction,actor:Actor,projectId:string,issue:ImportedIssue,
    system:boolean,provider:boolean,components?:Map<string,string>) {
    const extensions:Record<string,unknown> = {};
    for (const key of ['storyPoints','originalEstimate','remainingEstimate','customFields'] as const)
      if (issue[key] !== undefined) extensions[key] = issue[key];
    for (const [field,key,table] of [
      ['components','components','project_components'],
      ['versions','affectedVersions','release_versions'],
      ['fixVersions','fixVersions','release_versions'],
    ] as const) {
      const input = issue[field];
      if (!input?.length) continue;
      extensions[key] = await inImportField(field,async () => {
        const ids = new Set<string>();
        for (const name of input) {
          const prepared = field === 'components' ? components : undefined;
          let id = prepared ? prepared.get(name) : await this.catalogueId(tx,table,projectId,name);
          if (!id && (system || provider && await this.access.can(actor,
            table === 'project_components' ? 'components.manage' : 'releases.manage',{projectId},tx.client,'write'))) {
            id = table === 'project_components'
              ? (await this.components.create(actor,projectId,parse(componentCreateSchema,{name}))).id
              : (await this.releases.create(actor,projectId,parse(createVersionSchema,{name}))).id;
            prepared?.set(name,id);
          }
          if (id) ids.add(id);
          else if (!provider) throw missing();
        }
        return [...ids];
      });
    }
    return Object.keys(extensions).length ? extensions : undefined;
  }
}
