import {Catch, Controller, Get, HttpCode, Inject, Injectable, Post, Put, Req, UseFilters, type ArgumentsHost} from '@nestjs/common';
import {
  defaultMailTemplate, idSchema, mailTemplateEventOptionSchema, mailTemplateKindSchema, mailTemplateLanguageSchema,
  mailTemplatePreviewInputSchema, mailTemplatePreviewSchema, mailTemplateQuerySchema, mailTemplateSaveSchema,
  mailTemplateViewSchema, pageResultSchema, searchPageSchema, type AppLocale, type MailTemplate, type MailTemplateKind,
  type MailTemplateLanguage, type MailTemplateSave, type NotificationKind, type NotificationRuleKind,
} from '@taskcup/shared';
import {AccessService, ApiError, ApiFilter, Database, parse, Require, resourceNotFound, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import type {PoolClient} from 'pg';
import {renderMail} from './template';
import {mailLayoutParts} from './template-html';
import type {MailItem} from './enqueue';

type StoredTemplate = {version: number; template: MailTemplate | null};
type TemplateScope = {
  kind: MailTemplateKind; language: MailTemplateLanguage; projectId?:string; event?:NotificationRuleKind;
};
type Connection = Pick<PoolClient,'query'>;
const defaultVersion = {version:1,template:null};
const templateView = ({version, template}: StoredTemplate) => ({version, configured:template !== null, template:template ?? defaultMailTemplate});
const templateEventPage = pageResultSchema(mailTemplateEventOptionSchema);
const kindParam = ApiParam('kind',mailTemplateKindSchema);
const languageParam = ApiParam('language',mailTemplateLanguageSchema);
const projectParam = ApiParam('projectId',idSchema);
const sampleTitle: Record<AppLocale, string> = {
  en: 'Review shipment documents',
  es: 'Revisar los documentos del envío',
  de: 'Versandunterlagen prüfen',
  ja: '出荷書類を確認する',
  fr: 'Vérifier les documents d’expédition',
  'pt-BR': 'Conferir os documentos de envio',
  ru: 'Сверить документы на поставку',
  it: 'Verificare i documenti di spedizione',
  nl: 'Verzenddocumenten controleren',
  pl: 'Sprawdzić dokumenty wysyłkowe',
  tr: 'Sevkiyat belgelerini kontrol et',
  id: 'Periksa dokumen pengiriman',
  'zh-CN': '核对发货单据',
  fa: 'بررسی اسناد ارسال',
  cs: 'Zkontrolovat přepravní doklady',
};

function templateScope(kind: string, language: string, query: unknown, projectId?: string): TemplateScope {
  const input = {kind:parse(mailTemplateKindSchema,kind),language:parse(mailTemplateLanguageSchema,language),
    ...parse(mailTemplateQuerySchema,query),projectId};
  if (input.kind === 'digest' && input.event)
    throw new ApiError(400,'INVALID_INPUT','A daily digest cannot be limited to one notification event');
  return input;
}

function checkLayout(template: MailTemplate) {
  if (!mailLayoutParts(template.html))
    throw new ApiError(400,'INVALID_INPUT','Place {{content}} in visible HTML text and limit markup nesting');
}

@Injectable()
export class MailTemplates {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async checkScope(client: Connection, {projectId,event}: Pick<TemplateScope,'projectId'|'event'>) {
    if (projectId && !(await client.query('SELECT FROM projects WHERE id=$1',[projectId])).rowCount)
      throw resourceNotFound();
    if (event?.startsWith('custom:')) {
      const {rows:[record]} = await client.query<{name:string}>('SELECT name FROM notification_custom_events WHERE id=$1',[event.slice(7)]);
      if (!record) throw resourceNotFound();
      return record.name;
    }
  }

  async events(query: unknown, projectId?: string) {
    if (projectId) await this.checkScope(this.db.pool,{projectId});
    const page = parse(searchPageSchema,query);
    return queryPage<{id:string;name:string;archived:boolean}>(this.db,{
      sql:`SELECT id,name,archived FROM notification_custom_events
        WHERE ($1::text IS NULL OR strpos(lower(name),lower($1))>0)`,
      values:[page.q],cursorContext:JSON.stringify(['mail-template-events',projectId,page.q]),
    },page,byName);
  }

  async view(scope: TemplateScope) {
    await this.checkScope(this.db.pool,scope);
    const {kind,language,event,projectId} = scope;
    const {rows: [row]} = event || projectId ? await this.db.pool.query<StoredTemplate>(
      `SELECT version,template FROM mail_template_overrides
       WHERE kind=$1 AND language=$2 AND (project_id=$3::uuid OR (project_id IS NULL AND $3 IS NULL))
         AND (event_key=$4::text OR (event_key IS NULL AND $4 IS NULL))`,
      [kind,language,projectId ?? null,event ?? null],
    ) : await this.db.pool.query<StoredTemplate>(
      'SELECT version,template FROM mail_notification_templates WHERE kind=$1 AND language=$2',[kind,language],
    );
    return templateView(row ?? defaultVersion);
  }

  async active(kind: MailTemplateKind, language: MailTemplateLanguage, items: readonly MailItem[]) {
    const projects = new Set(items.map(item => item.projectId));
    const projectId = projects.size === 1 ? items[0]?.projectId : undefined;
    const events = new Set(items.map(item => item.customEventId ? 'custom:' + item.customEventId : item.kind));
    const event = kind === 'notification' && projects.size <= 1 && events.size === 1 ? [...events][0] : undefined;
    const generic = event?.startsWith('custom:') ? 'customEvent' : event;
    const {rows:[row]} = await this.db.pool.query<{template:MailTemplate}>(`
      SELECT template FROM (
        SELECT template,
          CASE WHEN event_key IS NULL THEN 1
               ELSE 2 + 2*(project_id IS NOT NULL)::int + (event_key=$4)::int END AS priority
        FROM mail_template_overrides
        WHERE kind=$1 AND language=$2 AND template IS NOT NULL
          AND (project_id=$3::uuid OR project_id IS NULL)
          AND (event_key IS NULL OR event_key IN ($4::text,$5::text))
        UNION ALL
        SELECT template,0 FROM mail_notification_templates WHERE kind=$1 AND language=$2 AND template IS NOT NULL
      ) selected ORDER BY priority DESC LIMIT 1`,[kind,language,projectId ?? null,event ?? null,generic ?? null]);
    return row?.template;
  }

  save(actor: ActorRequest['actor'], scope: TemplateScope, input: MailTemplateSave) {
    if (input.template) checkLayout(input.template);
    const {kind,language,projectId,event} = scope;
    return this.db.transaction(async tx => {
      if (projectId) {
        await this.access.lockPermissionChanges(tx.client,'shared');
        await this.access.requireProject(actor,'mail.manage',projectId,tx.client);
      }
      await this.checkScope(tx.client,scope);
      const {rows: [row]} = event || projectId ? await tx.client.query<StoredTemplate>(
        `INSERT INTO mail_template_overrides(kind,language,project_id,event_key,version,template)
         SELECT $1,$2,$3::uuid,$4::text,2,$6
         WHERE $5::int=1 OR EXISTS (SELECT FROM mail_template_overrides
           WHERE kind=$1 AND language=$2 AND (project_id=$3::uuid OR (project_id IS NULL AND $3 IS NULL))
         AND (event_key=$4::text OR (event_key IS NULL AND $4 IS NULL)))
         ON CONFLICT (project_id,kind,language,event_key) DO UPDATE SET template=excluded.template,version=mail_template_overrides.version+1
         WHERE mail_template_overrides.version=$5::int RETURNING version,template`,
        [kind,language,projectId ?? null,event ?? null,input.version,input.template],
      ) : await tx.client.query<StoredTemplate>(
        `UPDATE mail_notification_templates SET template=$4,version=version+1
         WHERE kind=$1 AND language=$2 AND version=$3 RETURNING version,template`,
        [kind,language,input.version,input.template],
      );
      if (!row) throw new ApiError(409,'CONFLICT','The email template has changed');
      const view = templateView(row);
      const payload = {kind,language,event,version:view.version,configured:view.configured};
      tx.publish(projectId
        ? {type:'mail.project-template.changed',payload:{...payload,projectId,actorId:actor.id}}
        : {type:'mail.template.changed',payload});
      return view;
    });
  }

  async preview(scope: TemplateScope, template: MailTemplate) {
    const customEventName = await this.checkScope(this.db.pool,scope);
    checkLayout(template);
    const {language,kind,event} = scope;
    const sampleKind = event?.startsWith('custom:') ? 'customEvent' : (event ?? 'updated') as NotificationKind;
    return renderMail({language,zone:'UTC',digest:kind === 'digest',template,groups:[{
      key:'OPS-127',title:sampleTitle[language],
      at:new Date('2026-11-29T08:00:00Z'),url:'https://taskcup.example.test/browse/OPS-127', counts:{[sampleKind]:1},
      ...(customEventName && {details:[{actor:'',kind:sampleKind,customEventName}]}),
    }]});
  }
}

@Controller('admin/mail/templates')
@Require('mail.admin')
export class MailTemplatesController {
  constructor(@Inject(MailTemplates) private readonly templates: MailTemplates) {}

  @Get('events')
  @ApiResponse(templateEventPage)
  events(@ApiQuery(searchPageSchema) query: unknown) {
    return this.templates.events(query);
  }

  @Get(':kind/:language')
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplateViewSchema)
  view(@kindParam kind: string, @languageParam language: string, @ApiQuery(mailTemplateQuerySchema) query: unknown) {
    return this.templates.view(templateScope(kind,language,query));
  }

  @Put(':kind/:language')
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplateViewSchema)
  save(@Req() req: ActorRequest, @kindParam kind: string, @languageParam language: string,
    @ApiQuery(mailTemplateQuerySchema) query: unknown, @ApiBody(mailTemplateSaveSchema) input: unknown) {
    return this.templates.save(req.actor,templateScope(kind,language,query),parse(mailTemplateSaveSchema,input));
  }

  @Post(':kind/:language/preview')
  @HttpCode(200)
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplatePreviewSchema)
  preview(@kindParam kind: string, @languageParam language: string, @ApiQuery(mailTemplateQuerySchema) query: unknown,
    @ApiBody(mailTemplatePreviewInputSchema) input: unknown) {
    return this.templates.preview(templateScope(kind,language,query),parse(mailTemplatePreviewInputSchema,input).template);
  }
}

@Catch(ApiError)
class MailTemplateScopeFilter extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    super.catch(error.getStatus() === 404 ? resourceNotFound() : error,host);
  }
}

@UseFilters(MailTemplateScopeFilter)
@Controller('projects/:projectId/mail/templates')
@Require('mail.manage','projectId')
export class ProjectMailTemplatesController {
  constructor(@Inject(MailTemplates) private readonly templates: MailTemplates) {}

  @Get('events')
  @ApiResponse(templateEventPage)
  events(@projectParam projectId: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.templates.events(query,parse(idSchema,projectId));
  }

  @Get(':kind/:language')
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplateViewSchema)
  view(@projectParam projectId: string, @kindParam kind: string, @languageParam language: string,
    @ApiQuery(mailTemplateQuerySchema) query: unknown) {
    return this.templates.view(templateScope(kind,language,query,parse(idSchema,projectId)));
  }

  @Put(':kind/:language')
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplateViewSchema)
  save(@Req() req: ActorRequest, @projectParam projectId: string, @kindParam kind: string, @languageParam language: string,
    @ApiQuery(mailTemplateQuerySchema) query: unknown, @ApiBody(mailTemplateSaveSchema) input: unknown) {
    return this.templates.save(req.actor,templateScope(kind,language,query,parse(idSchema,projectId)),parse(mailTemplateSaveSchema,input));
  }

  @Post(':kind/:language/preview')
  @HttpCode(200)
  @UnscopedParams('kind','language')
  @ApiResponse(mailTemplatePreviewSchema)
  preview(@projectParam projectId: string, @kindParam kind: string, @languageParam language: string,
    @ApiQuery(mailTemplateQuerySchema) query: unknown, @ApiBody(mailTemplatePreviewInputSchema) input: unknown) {
    return this.templates.preview(templateScope(kind,language,query,parse(idSchema,projectId)),parse(mailTemplatePreviewInputSchema,input).template);
  }
}
