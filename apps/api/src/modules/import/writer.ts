import {Inject, Injectable} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import {createWorklogSchema,idSchema,issueHierarchyLevel,issueKeySchema,type Actor} from '@taskcup/shared';
import {AccessService,ApiError,parse,type Transaction} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';
import {BoardMoves} from '../boards';
import {IssueActivity,IssueLinks,IssueReader,Issues} from '../issues';
import {Worklogs} from '../worklog';
import {ImportJobs,type JobRow} from './jobs';
import type {ImportItem} from './preview';
import {importPeople,personReferences} from './references';
import {inImportField} from './row-errors';
import {ImportCatalogue,stringKey} from './writer-catalogue';
import {fileSourceReference,isFileSource,privateFilePrefix} from './source';
import {needsRevision,readableWriteSources,writeIdentity,writeSources,type IssueItem,type PreparedSources} from './writer-window';

type ImportedIssue = IssueItem['issue'];
type Link = {from:string;to:string;type:string};
export type WriteResult = {kind:ImportItem['kind']; outcome:'created'|'updated'|'skipped'; row:number};
export type BatchResult = {processed:number;created:number;skipped:number};
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const denied = () => new ApiError(403,'FORBIDDEN','Permission denied');
const effectFingerprint = (source:string,kind:'comment'|'worklog',position:number,value:unknown) =>
  createHash('sha256').update(JSON.stringify([source,kind,position,value])).digest('hex');
function effectFingerprints(source:string,kind:'comment'|'worklog',values:unknown[]) {
  const repeated = new Map<string,number>();
  return values.map((value,index) => {
    if (!source.startsWith('export:')) return effectFingerprint(source,kind,index,value);
    const content = JSON.stringify(value);
    const occurrence = repeated.get(content) ?? 0;
    repeated.set(content,occurrence+1);
    return effectFingerprint(source,kind,occurrence,value);
  });
}

@Injectable()
export class ImportWriter {
  constructor(
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(ImportJobs) private readonly jobs:ImportJobs,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(BoardMoves) private readonly boards:BoardMoves,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(Worklogs) private readonly worklogs:Worklogs,
    @Inject(IssueLinks) private readonly links:IssueLinks,
    @Inject(ImportCatalogue) private readonly catalogue:ImportCatalogue,
  ) {}

  async actor(tx:Transaction,job:JobRow) {
    try {
      return await this.jobs.resumeActor(tx,job);
    } catch (error) {
      if (!(error instanceof ApiError) || ![403,404,409].includes(error.getStatus())) throw error;
      throw new ApiError(403,'IMPORT_ACCESS_REVOKED','Import access was revoked');
    }
  }

  async write(tx:Transaction,actor:Actor,job:JobRow,item:ImportItem):Promise<WriteResult> {
    let outcome:WriteResult['outcome'] = 'created';
    switch (item.kind) {
      case 'project': await this.catalogue.projectCatalogue(tx,actor,item.project); break;
      case 'user': await this.catalogue.person(tx,actor,job,item.person); break;
      case 'role': await this.catalogue.grant(tx,actor,job,item); break;
      case 'link': await this.link(tx,actor,job,item.link); break;
      case 'issueLink': {
        const source = await this.issueForRow(tx,actor,job,item.row);
        if (!source) return {kind:item.kind,outcome:'skipped',row:item.row};
        const target = await this.resolveIssue(tx,actor,job,item.link.target);
        await this.linkIssues(actor,source.key,target.key,item.link.type);
        break;
      }
      case 'attachment': throw new Error('Attachments require a separate transfer');
      case 'issue': outcome = await this.issue(tx,actor,job,item); break;
    }
    return {kind:item.kind,outcome,row:item.row};
  }

  async writeBatch(tx:Transaction,actor:Actor,job:JobRow,candidates:readonly IssueItem[],projectKey:string|null,
    hasSources:boolean,preparedSources?:PreparedSources):Promise<BatchResult> {
    const first = candidates[0]!;
    const projectId = job.project_id ?? (projectKey && await this.catalogue.project(tx,actor,projectKey,
      'projectName' in first.issue ? first.issue.projectName : undefined));
    if (!projectId) throw missing();
    const identities = candidates.map(item => writeIdentity(job,item));
    const prepared = hasSources ? preparedSources?.get(projectId) : undefined;
    const existing = prepared ?? (hasSources ? await writeSources(tx,projectId,identities) : new Map<string,string|null>());
    if (existing.size && !prepared) {
      const readable = await readableWriteSources(tx,this.access,actor,projectId,existing,identities);
      if (identities.some(identity => needsRevision(existing,identity) || !readable(identity)))
        throw new ApiError(409,'IMPORT_INDIVIDUAL_ROW','Use individual work item creation');
    }
    const provider = Boolean(job.remote) || job.options.format !== 'csv' && job.options.format !== 'json';
    const remaining = candidates.filter((_,index) => !existing.has(identities[index]!.file));
    const assigned = [...new Set(remaining.flatMap(({issue}) => typeof issue.assignee === 'string' ? [issue.assignee] : []))];
    const people = assigned.length ? personReferences(await importPeople(this.access,tx.client,actor,projectId,assigned)) : new Map<string,string>();
    const authorRefs = job.project_id ? [] : [...new Set(remaining.flatMap(({issue}) =>
      issue.comments?.flatMap(comment => comment.author ? [comment.author] : []) ?? []))];
    const authors = authorRefs.length ? personReferences(await importPeople(this.access,tx.client,actor,projectId,authorRefs)) : new Map<string,string>();
    const matches = new Map<string,string|undefined>();
    const resolve = async (table:Parameters<ImportCatalogue['lookup']>[1],value:string|undefined) => {
      if (!value) return;
      const key = table+':'+value;
      if (!matches.has(key)) matches.set(key,await this.catalogue.lookup(tx,table,projectId,value,provider));
      return matches.get(key);
    };
    const parentRefs = [...new Set(remaining.flatMap(({issue}) => issue.parent ? ['source:'+issue.parent] : []))];
    const parents = new Map<string,string>();
    if (parentRefs.length) {
      const {rows:prior} = await tx.client.query<{reference:string;issue_id:string}>(
        'SELECT reference,issue_id FROM import_job_matches WHERE job_id=$1 AND reference=ANY($2::text[])',[job.id,parentRefs],
      );
      for (const match of prior) parents.set(match.reference,match.issue_id);
    }
    const components = await this.catalogue.batchComponents(tx,projectId,remaining.flatMap(({issue}) => issue.components ?? []));
    const bodies:{id:string;body:unknown}[] = [];
    const comments:Parameters<IssueActivity['addCommentsForImport']>[3][number][] = [];
    const commentSources:{issueId:string;fingerprint:string}[] = [];
    for (const [index,{issue}] of candidates.entries()) {
      const {reference,source,file} = identities[index]!;
      if (existing.has(file)) {
        const id = existing.get(file);
        if (reference !== undefined && id) parents.set('source:'+reference,id);
        continue;
      }
      const id = randomUUID();
      const assigneeId = typeof issue.assignee === 'string' ? people.get(stringKey(issue.assignee)) : issue.assignee;
      if (!provider && typeof issue.assignee === 'string' && !assigneeId) throw missing();
      let parentId:string|undefined;
      if (issue.parent) {
        parentId = parents.get('source:'+issue.parent) ?? (await this.resolveIssue(tx,actor,job,issue.parent)).id;
        parents.set('source:'+issue.parent,parentId);
      }
      if (reference !== undefined) parents.set('source:'+reference,id);
      const fingerprints = source === file ? [] : effectFingerprints(source,'comment',issue.comments ?? []);
      for (const [position,comment] of (issue.comments ?? []).entries()) {
        comments.push({issueId:id,body:comment.body,createdAt:comment.createdAt,
          authorId:comment.author ? authors.get(stringKey(comment.author)) : undefined});
        const fingerprint = fingerprints[position];
        if (fingerprint) commentSources.push({issueId:id,fingerprint});
      }
      bodies.push({id,body:{
        title:issue.title,description:issue.description,labels:issue.labels,dueDate:issue.dueDate,assigneeId,parentId,
        typeId:await resolve('issue_types',issue.type),priorityId:await resolve('project_issue_priorities',issue.priority),
        statusId:await resolve('issue_statuses',issue.status),
        extensions:await this.catalogue.extensionFields(tx,actor,projectId,issue,!job.project_id,provider,components),
      }});
    }
    const inserted = await this.issues.createImportBatch(tx,actor,projectId,bodies);
    // A project created by this attempt must also roll back if a per-row effect is needed.
    if (!inserted) throw new ApiError(409,'IMPORT_INDIVIDUAL_ROW','Use individual work item creation');
    await this.activity.addCommentsForImport(tx,actor,projectId,comments);
    if (commentSources.length) await tx.client.query(
      `INSERT INTO import_keyed_effects(issue_id,fingerprint)
       SELECT id,fingerprint FROM unnest($1::uuid[],$2::text[]) AS effects(id,fingerprint)`,
      [commentSources.map(row => row.issueId),commentSources.map(row => row.fingerprint)],
    );
    const sources:string[] = [];
    const ids:string[] = [];
    const refs:string[] = [];
    const matchesIds:string[] = [];
    let position = 0;
    for (const [index,{row}] of candidates.entries()) {
      const {reference,source,file} = identities[index]!;
      const already = existing.has(file);
      const id = already ? existing.get(file) : inserted[position++]!.id;
      if (!already && id) {
        sources.push(file);
        ids.push(id);
        if (source !== file) {
          sources.push(source);
          ids.push(id);
        }
      }
      if (id) {
        refs.push('row:'+row);
        matchesIds.push(id);
        if (reference !== undefined) {
          refs.push('source:'+reference);
          matchesIds.push(id);
        }
      }
    }
    // New source keys are reserved without ON CONFLICT: another job taking a key
    // after preparation rolls back the batch and sends its rows through the single writer.
    await tx.client.query(
      `WITH recorded AS (
         INSERT INTO import_issue_sources(project_id,source,issue_id,export_namespace)
         SELECT $1,source,id,$7 FROM unnest($2::text[],$3::uuid[]) record(source,id)
       )
       INSERT INTO import_job_matches(job_id,reference,issue_id)
       SELECT $4,ref,id FROM unnest($5::text[],$6::uuid[]) matches(ref,id)`,
      [projectId,sources,ids,job.id,refs,matchesIds,job.source_namespace],
    );
    return {processed:candidates.length,created:inserted.length,skipped:candidates.length-inserted.length};
  }

  private async resolveIssue(tx:Transaction,actor:Actor,job:JobRow,reference:string) {
    const {rows:[resolved]} = await tx.client.query<{issue_id:string}>(
      'SELECT issue_id FROM import_job_matches WHERE job_id=$1 AND reference=$2',[job.id,'source:'+reference],
    );
    if (resolved) return this.reader.find(actor,{id:resolved.issue_id},tx.client);
    const key = issueKeySchema.safeParse(reference);
    if (key.success) return this.reader.find(actor,{key:key.data},tx.client);
    throw missing();
  }

  async issueForRow(tx:Transaction,actor:Actor,job:JobRow,row:number) {
    const {rows:[resolved]} = await tx.client.query<{issue_id:string;effects_skipped:boolean}>(
      'SELECT issue_id,effects_skipped FROM import_job_matches WHERE job_id=$1 AND reference=$2',[job.id,'row:'+row],
    );
    if (!resolved) throw missing();
    if (resolved.effects_skipped) return null;
    return this.reader.find(actor,{id:resolved.issue_id},tx.client);
  }

  private async match(tx:Transaction,job:JobRow,row:number,reference:string|undefined,id:string|null,effectsSkipped=false) {
    if (id === null) return;
    await tx.client.query(
      `INSERT INTO import_job_matches(job_id,reference,issue_id,effects_skipped)
       SELECT $1,ref,$3,$4 FROM unnest($2::text[]) refs(ref) ON CONFLICT DO NOTHING`,
      [job.id,['row:'+row,...(reference === undefined ? [] : ['source:'+reference])],id,effectsSkipped],
    );
  }

  private async sprint(tx:Transaction,actor:Actor,projectId:string,issueId:string,reference:string) {
    await this.access.requireProject(actor,'board.view',projectId,tx.client);
    const {rows} = await tx.client.query<{id:string;board_id:string;version:number}>(
      `SELECT s.id,s.board_id,b.version FROM board_sprints s JOIN boards b ON b.id=s.board_id
       WHERE s.project_id=$1 AND s.deleted_at IS NULL AND s.status<>'completed' AND (lower(s.name)=lower($2) OR s.id=$3)
       ORDER BY s.id LIMIT 2`,[projectId,reference,idSchema.safeParse(reference).success ? reference : null],
    );
    if (rows.length !== 1) throw missing();
    const [sprint] = rows;
    await this.boards.move(actor,sprint!.board_id,{version:sprint!.version,issueIds:[issueId],sprintId:sprint!.id});
  }

  private async link(tx:Transaction,actor:Actor,job:JobRow,{from,to,type}:Link) {
    const source = await this.resolveIssue(tx,actor,job,from);
    const target = await this.resolveIssue(tx,actor,job,to);
    await this.linkIssues(actor,source.key,target.key,type);
  }

  private async linkIssues(actor:Actor,key:string,targetKey:string,type:string) {
    try { await this.links.create(actor,key,{type,targetKey}); }
    catch (error) {
      if (!(error instanceof ApiError) || error.getStatus() !== 409 ||
          (error.getResponse() as {error:{code:string}}).error.code !== 'CONFLICT') throw error;
    }
  }

  private async existingIssue(tx:Transaction,actor:Actor,projectId:string,issue:ImportedIssue) {
    if (!('issueKey' in issue) || !issue.issueKey) return;
    try {
      const current = await this.reader.find(actor,{key:issue.issueKey},tx.client);
      if (current.projectId === projectId) return current;
    } catch (error) {
      if (!(error instanceof ApiError) || error.getStatus() !== 404) throw error;
    }
  }

  private async reserveSource(tx:Transaction,projectId:string,source:string,namespace:string|null) {
    const reservation = await tx.client.query(
      `INSERT INTO import_issue_sources(project_id,source,export_namespace)
       VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[projectId,source,namespace],
    );
    if (reservation.rowCount) return;
    const {rows:[existing]} = await tx.client.query<{issue_id:string|null}>(
      'SELECT issue_id FROM import_issue_sources WHERE project_id=$1 AND source=$2 FOR UPDATE',[projectId,source],
    );
    return existing ?? {issue_id:null};
  }

  private async visibleSourceIssue(tx:Transaction,actor:Actor,projectId:string,id:string|null) {
    if (!id) return;
    try {
      const current = await this.reader.find(actor,{id},tx.client);
      if (current.projectId === projectId) return current;
    }
    catch (error) {
      if (!(error instanceof ApiError) || error.getStatus() !== 404) throw error;
    }
  }

  private async overlappingSource(tx:Transaction,actor:Actor,job:JobRow,projectId:string,sourceId:string) {
    const visible = this.access.visibleIssues(actor);
    const reference = '$'+(visible.values.length+1);
    const project = '$'+(visible.values.length+2);
    const jobId = '$'+(visible.values.length+3);
    const {rows} = await tx.client.query<{id:string}>(
      `SELECT DISTINCT i.id FROM import_issue_sources s JOIN (${visible.sql}) i ON i.id=s.issue_id AND i.project_id=s.project_id
       WHERE s.project_id=${project} AND ${fileSourceReference}=${reference} AND ${isFileSource}
         AND s.recorded_at<=(SELECT created_at FROM import_jobs WHERE id=${jobId})
         ${job.source_namespace ? 'AND s.export_namespace IS NULL' : ''} LIMIT 2`,
      [...visible.values,sourceId,projectId,job.id],
    );
    if (rows.length === 1) return this.visibleSourceIssue(tx,actor,projectId,rows[0]!.id);
  }

  private async related(tx:Transaction,actor:Actor,projectId:string,id:string,issue:ImportedIssue,system:boolean,
    replayKey?:string) {
    const claim = async (fingerprint?:string) => {
      if (!fingerprint) return true;
      return Boolean((await tx.client.query(
        'INSERT INTO import_keyed_effects(issue_id,fingerprint) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,fingerprint],
      )).rowCount);
    };
    const comments = replayKey ? effectFingerprints(replayKey,'comment',issue.comments ?? []) : [];
    for (const [index,comment] of (issue.comments ?? []).entries()) await inImportField('comments',async () => {
      if (!await claim(comments[index])) return;
      const authorId = system && comment.author ? await this.catalogue.resolvePerson(tx,actor,projectId,comment.author) : undefined;
      await this.activity.addCommentToIssue(tx,actor,{issueId:id,projectId},comment.body,undefined,undefined,undefined,{authorId,createdAt:comment.createdAt});
    });
    const worklogs = replayKey ? effectFingerprints(replayKey,'worklog',issue.worklogs ?? []) : [];
    for (const [index,entry] of (issue.worklogs ?? []).entries()) await inImportField('worklogs',async () => {
      if (!await claim(worklogs[index])) return;
      const {author,...input} = entry;
      const authorId = system && author ? await this.catalogue.resolvePerson(tx,actor,projectId,author) : undefined;
      await this.worklogs.add(actor,{id},parse(createWorklogSchema,input),undefined,undefined,authorId);
    });
    const sprint = issue.sprint;
    if (sprint) await inImportField('sprint',() => this.sprint(tx,actor,projectId,id,sprint));
  }

  private async issue(tx:Transaction,actor:Actor,job:JobRow,{row,issue}:Extract<ImportItem,{kind:'issue'}>):Promise<WriteResult['outcome']> {
    const projectId = job.project_id ?? ('projectKey' in issue
      ? await inImportField('projectKey',() => this.catalogue.project(tx,actor,issue.projectKey,issue.projectName)) : null);
    if (!projectId) throw missing();
    if (!job.project_id) await requireLiveMutationToken(tx.client,actor,projectId);
    const identity = writeIdentity(job,{kind:'issue',row,issue});
    const {source,reference} = identity;
    let current = await inImportField('issueKey',() => this.existingIssue(tx,actor,projectId,issue));
    const pendingSources:string[] = [];
    let conflictField:'issueKey'|'sourceId' = 'issueKey';
    if (!current) {
      let file = identity.file;
      let exact = await this.reserveSource(tx,projectId,file,job.source_namespace);
      if (exact?.issue_id && !await this.visibleSourceIssue(tx,actor,projectId,exact.issue_id)) {
        file = privateFilePrefix(job,actor.id)+identity.suffix;
        exact = await this.reserveSource(tx,projectId,file,job.source_namespace);
      }
      if (exact) {
        if (source !== identity.file && exact.issue_id && file === identity.file) {
          await tx.client.query(
            `WITH stable AS (
               INSERT INTO import_issue_sources(project_id,source,issue_id,export_namespace)
               VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING
             ) UPDATE import_issue_sources SET export_namespace=$4 WHERE project_id=$1 AND source=$5 AND export_namespace IS NULL`,
            [projectId,source,exact.issue_id,job.source_namespace,file],
          );
        }
        await this.match(tx,job,row,reference,exact.issue_id);
        return 'skipped';
      }
      pendingSources.push(file);
      let sourceOccupied = false;
      if (source !== identity.file) {
        const known = await this.reserveSource(tx,projectId,source,job.source_namespace);
        const linked = known?.issue_id ?? null;
        sourceOccupied = linked !== null;
        current = await this.visibleSourceIssue(tx,actor,projectId,linked);
        if (!linked || current) pendingSources.push(source);
        conflictField = 'sourceId';
      }
      if (!sourceOccupied && !job.remote && issue.sourceId !== undefined &&
          job.options.sourceMatches && job.options.sourceMatches !== 'create') {
        current = await this.overlappingSource(tx,actor,job,projectId,issue.sourceId);
        if (current && job.options.sourceMatches === 'skip') {
          await tx.client.query('DELETE FROM import_issue_sources WHERE project_id=$1 AND source=$2',[projectId,file]);
          if (source !== identity.file) await tx.client.query(
            'UPDATE import_issue_sources SET issue_id=$3 WHERE project_id=$1 AND source=$2',[projectId,source,current.id],
          );
          await this.match(tx,job,row,reference,current.id,true);
          return 'skipped';
        }
        conflictField = 'sourceId';
      }
    }
    const provider = Boolean(job.remote) || job.options.format !== 'csv' && job.options.format !== 'json';
    const parentRef = issue.parent;
    const parent = parentRef === undefined ? undefined
      : await inImportField('parent',() => this.resolveIssue(tx,actor,job,parentRef));
    let typeId = await inImportField('type',() => this.catalogue.lookup(tx,'issue_types',projectId,issue.type,provider));
    if (parent && !typeId) {
      const {rows:[type]} = await tx.client.query<{id:string}>(
        `SELECT id FROM issue_types WHERE project_id=$1 AND available AND hierarchy_level=$2
         ORDER BY is_default DESC,position,id LIMIT 1`,[projectId,issueHierarchyLevel(parent.type)-1],
      );
      if (!type) throw missing();
      typeId = type.id;
    }
    const statusId = await inImportField('status',() => this.catalogue.lookup(tx,'issue_statuses',projectId,issue.status,provider));
    const priorityId = await inImportField('priority',() => this.catalogue.lookup(tx,'project_issue_priorities',projectId,issue.priority,provider));
    const assigneeId = await inImportField('assignee',async () => {
      if (typeof issue.assignee !== 'string') return issue.assignee;
      const id = await this.catalogue.resolvePerson(tx,actor,projectId,issue.assignee);
      if (!provider && !id) throw missing();
      return id;
    });
    const reporterId = await inImportField('reporter',async () => {
      if (!('reporter' in issue) || !issue.reporter) return;
      const id = await this.catalogue.resolvePerson(tx,actor,null,issue.reporter);
      if (!provider && !id) throw missing();
      return id;
    });
    const extensions = await this.catalogue.extensionFields(tx,actor,projectId,issue,!job.project_id,provider);
    const fields = {
      title:issue.title,description:issue.description,typeId,statusId,priorityId,assigneeId,parentId:parent?.id,
      labels:issue.labels,dueDate:issue.dueDate,extensions,
    };
    let id:string;
    if (current) {
      if (reporterId && reporterId !== current.authorId) await inImportField('reporter',() => Promise.reject(denied()));
      const revisionKey = 'revision:'+current.id;
      const {id:currentId,updatedAt:currentVersion,descriptionVersion} = current;
      await inImportField(conflictField,() => this.issues.update(actor,{id:currentId},Object.fromEntries(Object.entries({
        ...fields,descriptionVersion:fields.description === undefined ? undefined : descriptionVersion,
      }).filter(([,value]) => value !== undefined)),{omitDetails:true,projectId,resolveLockedFields:async ({client},locked) => {
        const {rows:[revision]} = await client.query<{stale:boolean}>(
          `SELECT i.updated_at>coalesce(m.issue_updated_at,j.created_at) AS stale
           FROM issues i CROSS JOIN import_jobs j LEFT JOIN import_job_matches m ON m.job_id=j.id AND m.reference=$3
           WHERE i.id=$1 AND j.id=$2`,[locked.id,job.id,revisionKey],
        );
        if (locked.updatedAt !== currentVersion || revision?.stale)
          throw new ApiError(409,'CONFLICT','The work item changed during import');
        return {};
      }}));
      await this.related(tx,actor,projectId,current.id,issue,!job.project_id,source);
      await tx.client.query(
        `INSERT INTO import_job_matches(job_id,reference,issue_id,issue_updated_at)
         SELECT $1,$2,id,updated_at FROM issues WHERE id=$3
         ON CONFLICT (job_id,reference) DO UPDATE SET issue_updated_at=EXCLUDED.issue_updated_at`,
        [job.id,revisionKey,current.id],
      );
      id = current.id;
    } else {
      const created = await this.issues.createInTransaction(tx,actor,projectId,fields,
        id => this.related(tx,actor,projectId,id,issue,!job.project_id,source !== identity.file ? source : undefined),
        {publishCreated:false,suppressMentions:true,reporterId,omitDetails:true,placeStatus:true});
      id = created.id;
    }
    if (pendingSources.length) await tx.client.query(
      'UPDATE import_issue_sources SET issue_id=$3 WHERE project_id=$1 AND source=ANY($2::text[])',[projectId,pendingSources,id],
    );
    await this.match(tx,job,row,reference,id);
    return current ? 'updated' : 'created';
  }
}
