import {Inject, Injectable} from '@nestjs/common';
import {DatabaseError} from 'pg';
import {
  importPreviewRequestSchema, importSavedMappingDeleteSchema, importSavedMappingInputSchema, importSavedMappingUpdateSchema,
  pageSchema, type Actor, type ImportSavedMapping,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, type Transaction} from '../../core';
import {auditContext, auditCredentialName} from '../../core/audit';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {assertImportMapping} from './preview';
import {ImportParser} from './parser';
import {importCatalogues,importPeople,importProjects,personReferences} from './references';
import {ImportJobs} from './jobs';

const columns = 'id,name,mapping,version';
const scope = 'owner_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid';
const conflict = () => new ApiError(409,'CONFLICT','The saved mapping changed. Reload it and try again');
const duplicate = () => new ApiError(409,'CONFLICT','A saved mapping with that name already exists');

@Injectable()
export class Imports {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(ImportParser) private readonly parser:ImportParser,
    @Inject(ImportJobs) private readonly jobs:ImportJobs,
  ) {}

  async preview(actor: Actor, projectId: string | null, body: unknown) {
    const input = parse(importPreviewRequestSchema,body);
    if (projectId) await this.access.requireProject(actor,'issue.create',projectId,undefined,undefined,'read');
    return this.jobs.withPreviewSlot(actor,projectId,async () => {
      const references = await this.validationReferences(actor,projectId,input.format === 'json' || Boolean(input.mapping));
      return (await this.parser.validate({kind:'legacy',system:!projectId,request:input,references})).report;
    });
  }

  async validationReferences(actor:Actor,projectId:string|null,needed:boolean) {
    if (!needed) return {people:new Set<string>(),projects:new Set<string>()};
    const targets = projectId ? [{id:projectId,key:null,actions:[]}] : await importProjects(this.access,this.db.pool,actor);
    const [people,catalogues] = await Promise.all([
      importPeople(this.access,this.db.pool,actor,projectId),
      importCatalogues(this.access,this.db.pool,actor,targets),
    ]);
    const projects = new Set(targets.flatMap(({key}) => key ?? []));
    return {people:new Set(personReferences(people).keys()),projects,catalogues};
  }

  list(actor: Actor, projectId: string | null, query: unknown) {
    const selection = projectId ? 'project_id=$2' : 'project_id IS NULL';
    return queryPage<ImportSavedMapping>(this.db,{
      sql:`SELECT ${columns} FROM import_saved_mappings WHERE owner_id=$1 AND ${selection}`,
      values:projectId ? [actor.id,projectId] : [actor.id],
      cursorContext:JSON.stringify(['import.mappings',actor.id,projectId?.toLowerCase() ?? null]),
    },parse(pageSchema,query),byName);
  }

  private async authorizeSave({client}: Transaction, actor: Actor, projectId: string | null) {
    await this.access.lockPermissionChanges(client,'shared');
    await requireLiveMutationToken(client,actor,projectId ?? undefined);
    if (projectId) await this.access.requireProject(actor,'import.project',projectId,client);
    else if (!await this.access.can(actor,'import.system',{},client)) throw new ApiError(403,'FORBIDDEN','Permission denied');
  }

  async create(actor: Actor, projectId: string | null, body: unknown) {
    const {name,mapping} = parse(importSavedMappingInputSchema,body);
    assertImportMapping(mapping,!projectId);
    return this.db.transaction(async tx => {
      await this.authorizeSave(tx,actor,projectId);
      const {rows:[saved]} = await tx.client.query<ImportSavedMapping>(
        `INSERT INTO import_saved_mappings(owner_id,project_id,name,mapping) VALUES($1,$2,$3,$4)
         ON CONFLICT (owner_id,project_id,name) DO NOTHING RETURNING ${columns}`,
        [actor.id,projectId,name,mapping],
      );
      if (!saved) throw duplicate();
      const audit = auditContext.getStore();
      if (audit && audit.action === (projectId ? 'import.project' : 'import.system'))
        audit.objectName = auditCredentialName(saved.name) ?? undefined;
      return saved;
    });
  }

  private async lockMapping(tx: Transaction, actor: Actor, projectId: string | null, id: string, version: number) {
    await this.authorizeSave(tx,actor,projectId);
    const {rows:[current]} = await tx.client.query<{version:number}>(
      `SELECT version FROM import_saved_mappings WHERE id=$3 AND ${scope} FOR UPDATE`,[actor.id,projectId,id],
    );
    if (!current) throw new ApiError(404,'NOT_FOUND','Resource not found');
    if (current.version !== version) throw conflict();
  }

  async update(actor: Actor, projectId: string | null, id: string, body: unknown) {
    const {version,name,mapping} = parse(importSavedMappingUpdateSchema,body);
    assertImportMapping(mapping,!projectId);
    try {
      return await this.db.transaction(async tx => {
        await this.lockMapping(tx,actor,projectId,id,version);
        if (version === 2_147_483_647) throw conflict();
        const {rows:[saved]} = await tx.client.query<ImportSavedMapping>(
          `UPDATE import_saved_mappings SET name=$2,mapping=$3,version=version+1 WHERE id=$1 RETURNING ${columns}`,
          [id,name,mapping],
        );
        return saved!;
      });
    } catch (error) {
      if (error instanceof DatabaseError && error.code === '23505' && error.constraint === 'import_saved_mappings_owner_id_project_id_name_key')
        throw duplicate();
      throw error;
    }
  }

  async remove(actor: Actor, projectId: string | null, id: string, query: unknown) {
    const {version} = parse(importSavedMappingDeleteSchema,query);
    await this.db.transaction(async tx => {
      await this.lockMapping(tx,actor,projectId,id,version);
      await tx.client.query('DELETE FROM import_saved_mappings WHERE id=$1',[id]);
      return {id};
    });
  }
}
