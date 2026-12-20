import {Inject,Injectable} from '@nestjs/common';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {taskcupNumber,captchaSchema,collectorEnvironmentKeys,formLinkSchema,formUploadCaptchaHeader,formVersionSchema,mentionRanges,
  type Actor,type CollectorFormSubmission,type FormTemplate} from '@taskcup/shared';
import type {Request} from 'express';
import type {PoolClient} from 'pg';
import {z,ZodError} from 'zod';
import {AccessService,ApiError,Database,tokenHash,type Transaction} from '../../core';
import {clientAddress} from '../../core/client-address';
import {compileNetworks,ipAllowlistBypassed} from '../../core/data-policy';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {clusterSigningKey} from '../../core/pagination';
import {admittedAccount} from '../../core/selectable-people';
import {positiveSetting} from '../../core/token-admission';
import {consumeLoginProof,issueLoginProof,loginProofBaseBits} from '../auth';
import {accountSessionProof} from '../sessions';
import {formConflict,formInputError,formMissing,mappedSprintValue,validateFormAnswers} from './fields';
import {findFormTemplate,formReporter} from './store';
import {FormSubmissions} from './submissions';
import {IssueAttachments,type StagedAttachmentBatch} from '../issues';
import {answersForUploads,validateUploads,type FormUpload} from './form-attachments';
import {FormReferences,referenceKind,unavailableFormChoice} from './references';

const grantLifetimeMs=60*60_000;
const rateDeadlineMs=1000;
const budgetCeiling=2147483646;
export const uploadCaptchaSchema=z.string().max(512)
  .describe('JSON-encoded CAPTCHA solution with challenge and nonce. Required before accepting files on a public form.');
type Connection=Pick<PoolClient,'query'>;
const grantSchema=z.object({parent:z.string().max(255),version:formVersionSchema,expires:taskcupNumber().int()}).strict();
type Grant=z.infer<typeof grantSchema>;
type Source={kind:'share';actor:Actor|null}|{kind:'collector';grant:Grant};
type Admission={initial:FormTemplate;source:Source;reporter:{actor:Actor;exposeIssue:boolean}};
export type FormUploadAdmission={intake:Admission;limit:number};

function uploadCaptcha(req:Request):CollectorFormSubmission['captcha'] {
  const header=uploadCaptchaSchema.safeParse(req.get(formUploadCaptchaHeader));
  if (!header.success) return undefined;
  try {
    return captchaSchema.safeParse(JSON.parse(header.data)).data;
  } catch {
    return undefined;
  }
}

export function collectorOrigin(value:string|undefined) {
  if (!value || value.length>2048) return null;
  try {
    const url=new URL(value);
    if (['http:','https:'].includes(url.protocol) && !url.username && !url.password &&
      /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])$/.test(url.hostname)) return url.origin;
  } catch { /* Malformed referrers have no origin. */ }
  return null;
}

const webOrigin=()=>process.env.APP_ORIGIN??'http://localhost:5173';

const environmentLabels={pageUrl:'Page URL',browser:'Browser',os:'OS'} as const;

function collectorEnvironment(form:FormTemplate,source:Source,input:CollectorFormSubmission['environment']) {
  if (!input) return undefined;
  if (source.kind!=='collector') throw formInputError('Environment information is only available in a collector');
  const data=collectorEnvironmentKeys.flatMap(key=>{
    const value=input[key];
    if (value===undefined) return [];
    if (!form.collector?.environment?.includes(key)) throw formInputError('Environment field is unavailable');
    if (key!=='pageUrl') return [environmentLabels[key]+': '+value];
    if (collectorOrigin(value)!==source.grant.parent) throw formInputError('Page URL must use the collector origin');
    const url=new URL(value);
    return [environmentLabels[key]+': '+url.origin+url.pathname];
  });
  return data.join('\n')||undefined;
}

@Injectable()
export class PublicForms {
  private readonly ipLimit=Math.min(positiveSetting('FORMS_PUBLIC_IP_POSTS_PER_MINUTE',60),budgetCeiling);
  private readonly projectLimit=Math.min(positiveSetting('FORMS_PUBLIC_PROJECT_POSTS_PER_MINUTE',300),budgetCeiling);

  constructor(@Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(FormSubmissions) private readonly submissions:FormSubmissions,
    @Inject(IssueAttachments) private readonly attachments:IssueAttachments,
    @Inject(FormReferences) private readonly references:FormReferences) {}

  private async allowedTemplate(client:Connection,form:FormTemplate,kind:Source['kind']) {
    if (!form.enabled || (kind==='share' ? !!form.collector : form.access!=='public' || !form.collector))
      throw formMissing();
    const {rows:[project]}=await client.query<{available:boolean;public:boolean}>(`SELECT
      NOT p.archived AND EXISTS (
        SELECT FROM issue_types t WHERE t.project_id=p.id AND t.id=$2 AND t.available AND NOT t.subtask
      ) AS available,
      s.anonymous AND NOT EXISTS (SELECT FROM policy_blocked_projects('anonymous') denied WHERE denied=p.id)
        AND NOT EXISTS (SELECT FROM policy_blocked_projects('publicLinks') denied WHERE denied=p.id) AS public
      FROM projects p CROSS JOIN policy_settings s WHERE p.id=$1 AND s.singleton`,[form.projectId,form.typeId]);
    if (!project?.available || (form.access==='public' && !project.public)) throw formMissing();
    return form;
  }

  private async reporter(client:Connection,form:FormTemplate,source:Source,lock=false) {
    const actor=source.kind==='share' ? source.actor : null;
    if (form.access!=='public') {
      if (!actor) throw formMissing();
      if (form.access==='organization' && actor.guest) throw formMissing();
      if (await this.access.can({...actor},'issue.create',{projectId:form.projectId},client,'write'))
        return {actor,exposeIssue:true};
      if (form.access==='limited') {
        if (!await this.access.can({...actor},'project.view',{projectId:form.projectId},client,'read')) throw formMissing();
        throw new ApiError(403,'FORBIDDEN','Issue creation permission is required for this form');
      }
    }
    const reporter=form.reporterId && await formReporter(client,form.reporterId,lock);
    if (!reporter || !await this.access.can(reporter,'issue.create',{projectId:form.projectId},client,'write')) throw formMissing();
    return {actor:reporter,exposeIssue:false};
  }

  private async checkCurrentAdmission(client:PoolClient,req:Request,source:Source) {
    if (!ipAllowlistBypassed()) {
      const {rows:[policy]}=await client.query<{ip_allowlist:string[]}>('SELECT ip_allowlist FROM policy_settings WHERE singleton');
      if (policy?.ip_allowlist.length && !compileNetworks(policy.ip_allowlist)(await clientAddress(req))) throw formMissing();
    }
    const actor=source.kind==='share'?source.actor:null;
    if (!actor) return source;
    const {rows:[current]}=await client.query<Pick<Actor,'sysadmin'|'guest'|'directoryActions'>>(`SELECT u.sysadmin,
      directory_actions(u) AS "directoryActions",EXISTS(SELECT FROM policy_guests g WHERE g.user_id=u.id) AS guest
      FROM users u WHERE id=$1 AND NOT u.service_account AND ${admittedAccount('u')} FOR SHARE OF u`,[actor.id]);
    if (!current || !await accountSessionProof(client,actor)) throw formMissing();
    return {kind:'share' as const,actor:{...actor,...current,sysadmin:actor.sysadmin && current.sysadmin}};
  }

  private session(req:Request) {
    return this.access.authenticate(req.get('cookie'),false);
  }

  async view(id:string,req:Request) {
    const form=await this.allowedTemplate(this.db.pool,await findFormTemplate(this.db.pool,id),'share');
    const actor=form.access==='public'?null:await this.session(req);
    await this.reporter(this.db.pool,form,{kind:'share',actor});
    const fields=await this.references.templateFields(this.db.pool,actor,form.projectId,form.fields,form.typeId,true);
    return formLinkSchema.parse({...form,fields});
  }

  private async signature(id:string,address:string,payload:string) {
    return createHmac('sha256',await clusterSigningKey(this.db))
      .update(JSON.stringify(['taskcup.forms.collector.v1',id,address,payload])).digest('base64url');
  }

  async collectorPage(id:string,req:Request) {
    const parent=collectorOrigin(req.get('referer'));
    const form=await this.allowedTemplate(this.db.pool,await findFormTemplate(this.db.pool,id),'collector');
    const origins=form.collector!.origins.filter(origin=>collectorOrigin(origin)===origin);
    if (!parent || !origins.includes(parent)) throw formMissing();
    const grant:Grant={parent,version:form.version,expires:Date.now()+grantLifetimeMs};
    const payload=Buffer.from(JSON.stringify(grant)).toString('base64url');
    const signature=await this.signature(form.id,await clientAddress(req),payload);
    await this.reporter(this.db.pool,form,{kind:'collector',grant});
    const {buttonText,trigger='floating',environment=[]}=form.collector!;
    const fields=await this.references.templateFields(this.db.pool,null,form.projectId,form.fields);
    return {form:formLinkSchema.parse({...form,fields}),buttonText,trigger,environment,parent,grant:payload+'.'+signature};
  }

  private async collectorSource(id:string,req:Request):Promise<Source> {
    const header=req.get('x-taskcup-collector');
    if (req.get('origin')!==webOrigin() || !header || header.length>1024) throw formMissing();
    const match=/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(header);
    if (!match) throw formMissing();
    const payload=match[1]!;
    const expected=await this.signature(id,await clientAddress(req),payload);
    if (!timingSafeEqual(Buffer.from(expected),Buffer.from(match[2]!))) throw formMissing();
    const grant=grantSchema.parse(JSON.parse(Buffer.from(payload,'base64url').toString('utf8')));
    if (Date.now()>=grant.expires) throw formMissing();
    return {kind:'collector',grant};
  }

  private verifyCollector(form:FormTemplate,source:Source) {
    if (source.kind==='collector' && (Date.now()>=source.grant.expires || source.grant.version!==form.version ||
      !form.collector?.origins.includes(source.grant.parent))) throw formMissing();
  }

  private async binding(req:Request,form:FormTemplate,source:Source) {
    return {
      bucket:JSON.stringify(['forms',form.id,form.version,source.kind==='collector'?source.grant.parent:null]),
      address:'visitor:'+tokenHash(await clientAddress(req)),
    };
  }

  async challenge(id:string,req:Request,kind:Source['kind']) {
    const source=kind==='collector' ? await this.collectorSource(id,req) : {kind:'share' as const,actor:null};
    const form=await this.allowedTemplate(this.db.pool,await findFormTemplate(this.db.pool,id),kind);
    if (form.access!=='public') throw formMissing();
    this.verifyCollector(form,source);
    await this.reporter(this.db.pool,form,source);
    try {
      return await issueLoginProof(this.db,await this.binding(req,form,source));
    } catch (error) {
      if (error instanceof ApiError && error.getStatus()===429) await wait(rateDeadlineMs);
      throw error;
    }
  }

  private async intakeAdmission(id:string,req:Request,kind:Source['kind']):Promise<Admission> {
    const collector=kind==='collector' ? await this.collectorSource(id,req) : null;
    const initial=await this.allowedTemplate(this.db.pool,await findFormTemplate(this.db.pool,id),kind);
    const source=collector??{kind:'share' as const,actor:initial.access==='public'?null:await this.session(req)};
    this.verifyCollector(initial,source);
    return {initial,source,reporter:await this.reporter(this.db.pool,initial,source)};
  }

  async admitUploads(id:string,req:Request,kind:Source['kind']):Promise<FormUploadAdmission> {
    const intake=await this.intakeAdmission(id,req,kind);
    if (!intake.initial.fields.some(field=>field.kind==='attachment'))
      throw formInputError('This form has no attachment field');
    if (intake.initial.access==='public') {
      await this.admitIp(req);
      await this.admitPublicSubmission(req,intake.initial,intake.source,uploadCaptcha(req));
    }
    try {
      await this.attachments.requireUploads(intake.reporter.actor,intake.initial.projectId);
    } catch (error) {
      if (!intake.reporter.exposeIssue && error instanceof ApiError && [403,404].includes(error.getStatus())) throw formMissing();
      throw error;
    }
    return {intake,limit:await this.attachments.uploadLimit()};
  }

  async submit(id:string,req:Request,input:CollectorFormSubmission,kind:Source['kind'],
    upload?:{admission:FormUploadAdmission;files:readonly FormUpload[]}) {
    const {initial,source}=upload?.admission.intake??await this.intakeAdmission(id,req,kind);
    if (initial.access==='public') {
      if (!upload) await this.admitIp(req);
      if (!input.email) throw formInputError('Enter an email address');
    } else if (input.email || input.captcha) throw formInputError('Email and CAPTCHA are only used for public forms');
    if (initial.version!==input.version) throw formConflict();
    validateUploads(initial.fields,input.answers,upload?.files??[]);
    const intakeInput={...input,collectorContext:collectorEnvironment(initial,source,input.environment)};
    if (initial.access==='public' && !upload) await this.admitPublicSubmission(req,initial,source,input.captcha);
    const save=async (batch?:StagedAttachmentBatch<FormUpload>)=>this.db.transaction(async tx=>{
      const {client}=tx;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,initial.projectId);
      await this.access.lockPermissionChanges(client,'shared');
      await this.access.lockProjectArchive(client,initial.projectId);
      const current=await this.checkCurrentAdmission(client,req,source);
      const form=await this.allowedTemplate(client,await findFormTemplate(client,id,initial.projectId,true),kind);
      this.verifyCollector(form,source);
      const reporter=await this.reporter(client,form,current,true);
      if (form.version!==input.version || form.version!==initial.version) throw formConflict();
      const submitterId=current.kind==='share' ? current.actor?.id??null : null;
      const supplied=batch?answersForUploads(form.fields,input.answers,batch.ids):input.answers;
      const submitter=current.kind==='share'?current.actor:null;
      const fields=await this.references.templateFields(client,submitter,form.projectId,form.fields,form.typeId,true);
      const visible=new Set(fields.map(field=>field.id));
      if (form.fields.some(field=>referenceKind(field.kind) && !visible.has(field.id) && Object.hasOwn(supplied,field.id)))
        throw unavailableFormChoice();
      const answers=await validateFormAnswers(client,fields,supplied,true);
      if (submitter && submitter.id!==reporter.actor.id && mappedSprintValue(fields,answers) &&
        !await this.access.can(submitter,'board.rank',{projectId:form.projectId},client,'write')) throw unavailableFormChoice();
      if (!reporter.exposeIssue && form.fields.some(field=>{
        const value=answers[field.id];
        return field.mapping && typeof value==='string' && mentionRanges(value).length>0;
      })) throw formInputError('Remove user and team mentions before submitting this form');
      const addFiles=batch && ((transaction:Transaction,issueId:string)=>batch.add(transaction,reporter.actor,issueId));
      if (reporter.exposeIssue) return this.submissions.create(tx,reporter.actor,form,intakeInput,true,submitterId,answers,addFiles);
      try {
        return await this.submissions.create(tx,reporter.actor,form,intakeInput,false,submitterId,answers,addFiles);
      } catch (error) {
        if (error instanceof ZodError) throw formInputError('The answers could not be saved to this form');
        if (error instanceof ApiError) {
          const status=error.getStatus();
          if (status===403 || status===404) throw formMissing();
          if (status>=400 && status<500) throw new ApiError(status,'FORM_INTAKE_FAILED','The answers could not be saved to this form');
        }
        throw error;
      }
    });
    if (!upload?.files.length) return save();
    return this.attachments.withStagedUploads(upload.files,save);
  }

  private async admitIp(req:Request) {
    const ipBucket='visitor:forms:ip:'+tokenHash(await clientAddress(req));
    await this.reserve(req,performance.now()+rateDeadlineMs,ipBucket,this.ipLimit);
  }

  private async admitPublicSubmission(req:Request,form:FormTemplate,source:Source,captcha:CollectorFormSubmission['captcha']) {
    if (!captcha || !await consumeLoginProof(this.db.pool,await this.binding(req,form,source),loginProofBaseBits,captcha))
      throw new ApiError(400,'CAPTCHA_REQUIRED','Complete the verification challenge before posting');
    await this.reserve(req,performance.now()+rateDeadlineMs,'visitor:forms:project:'+form.projectId,this.projectLimit);
  }

  private async reserve(req:Request,deadline:number,bucket:string,max:number) {
    for (;;) {
      const {rows:[row]}=await this.db.pool.query<{waitMs:number}>(`INSERT INTO login_limits AS b (bucket,attempts,expires_at)
        VALUES ($1,1,statement_timestamp()+interval '1 minute')
        ON CONFLICT (bucket) DO UPDATE SET
          attempts=CASE WHEN b.expires_at<=statement_timestamp() THEN 1 ELSE least(b.attempts::bigint+1,$2::bigint+1)::int END,
          expires_at=CASE WHEN b.expires_at<=statement_timestamp() THEN excluded.expires_at ELSE b.expires_at END
        RETURNING CASE WHEN attempts<=$2 THEN 0
          ELSE greatest(1,ceil(extract(epoch FROM expires_at-statement_timestamp())*1000)::int) END AS "waitMs"`,[bucket,max]);
      if (!row!.waitMs) return;
      const remaining=deadline-performance.now();
      if (remaining<=0) {
        req.res?.setHeader('Retry-After',Math.ceil(row!.waitMs/1000));
        throw new ApiError(429,'RATE_LIMITED','Anonymous posting limit reached');
      }
      await wait(Math.ceil(Math.min(remaining,row!.waitMs)));
    }
  }
}
