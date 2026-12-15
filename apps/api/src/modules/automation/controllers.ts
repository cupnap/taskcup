import {Controller,Delete,Get,HttpCode,Inject,Patch,Post,Put,Req} from '@nestjs/common';
import {automationLimitsSchema,automationRuleBundleSchema,automationRuleCopySchema,automationRuleListSchema,automationRuleToggleSchema,
  automationRuleInputSchema,automationRuleSchema,automationRuleUpdateSchema,automationRunSchema,automationTemplateSchema,automationWebhookSecretSchema,
  automationProjectLimitsSchema,automationProjectUsageSchema,automationUsageSchema,idSchema,pageResultSchema,pageSchema,pluginProcessCatalogSchema,projectResultSchema} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {demoMode} from '../../core/demo-mode';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {issueRuleFields} from '../issues';
import {Projects} from '../projects';
import {AutomationJournal} from './journal';
import {AutomationRules} from './rules';
import {AutomationUsage} from './usage';
import {AutomationIncoming} from './incoming';
import {bundle,templates} from './portable';

const empty=z.object({}).strict();
class RuleRoutes {
  constructor(@Inject(AutomationRules) protected readonly rules:AutomationRules,
    @Inject(AutomationJournal) protected readonly journal:AutomationJournal,
    @Inject(AutomationIncoming) protected readonly incoming:AutomationIncoming) {}

  @Get('fields') @ApiResponse(z.array(z.object({key:z.string(),label:z.string().optional()})))
  fields(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return issueRuleFields();
  }
  @Get('rules') @ApiResponse(pageResultSchema(automationRuleSchema))
  list(@Req() req:ActorRequest,@ApiQuery(automationRuleListSchema) query:unknown) {
    return this.rules.list(req.scope?.projectId??null,parse(automationRuleListSchema,query));
  }
  @Get('plugin-actions') @ApiResponse(pageResultSchema(pluginProcessCatalogSchema))
  pluginActions(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.rules.pluginActions(req.scope?.projectId??null,parse(pageSchema,query));
  }
  @Get('rules/:ruleId') @UnscopedParams('ruleId') @ApiResponse(automationRuleSchema)
  get(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.get(req.scope?.projectId??null,parse(idSchema,id));
  }
  @Post('rules') @ApiResponse(automationRuleSchema)
  create(@Req() req:ActorRequest,@ApiBody(automationRuleInputSchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.save(req.actor,req.scope?.projectId??null,parse(automationRuleInputSchema,input));
  }
  @Get('templates') @ApiResponse(z.array(automationTemplateSchema))
  templates(@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return templates;
  }
  @Get('rules/:ruleId/export') @UnscopedParams('ruleId') @ApiResponse(automationRuleBundleSchema)
  async export(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return bundle(await this.rules.get(req.scope?.projectId??null,parse(idSchema,id)));
  }
  @Post('rules/import') @ApiResponse(z.array(automationRuleSchema))
  import(@Req() req:ActorRequest,@ApiBody(automationRuleBundleSchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.import(req.actor,req.scope?.projectId??null,parse(automationRuleBundleSchema,input).rules);
  }
  @Post('rules/:ruleId/copy') @UnscopedParams('ruleId') @ApiResponse(automationRuleSchema)
  copy(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiBody(automationRuleCopySchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.copy(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(automationRuleCopySchema,input).name);
  }
  @Patch('rules/:ruleId/enabled') @UnscopedParams('ruleId') @ApiResponse(automationRuleSchema)
  toggle(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiBody(automationRuleToggleSchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.toggle(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(automationRuleToggleSchema,input));
  }
  @Post('rules/:ruleId/webhook-secret') @UnscopedParams('ruleId') @HttpCode(204)
  rotate(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiBody(automationWebhookSecretSchema) input:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.incoming.rotate(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(automationWebhookSecretSchema,input).secret);
  }
  @Put('rules/:ruleId') @UnscopedParams('ruleId') @ApiResponse(automationRuleSchema)
  replace(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiBody(automationRuleUpdateSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const input=parse(automationRuleUpdateSchema,body);
    return this.rules.save(req.actor,req.scope?.projectId??null,input,parse(idSchema,id),input.version);
  }
  @Delete('rules/:ruleId') @UnscopedParams('ruleId') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.rules.remove(req.actor,req.scope?.projectId??null,parse(idSchema,id));
  }
  @Get('runs') @ApiResponse(pageResultSchema(automationRunSchema))
  runs(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.journal.list(req.actor,req.scope?.projectId??null,null,parse(pageSchema,query));
  }
  @Get('rules/:ruleId/runs') @UnscopedParams('ruleId') @ApiResponse(pageResultSchema(automationRunSchema))
  ruleRuns(@Req() req:ActorRequest,@ApiParam('ruleId',idSchema) id:string,@ApiQuery(pageSchema) query:unknown) {
    return this.journal.list(req.actor,req.scope?.projectId??null,parse(idSchema,id),parse(pageSchema,query));
  }
}
@Controller('projects/:projectId/automation') @Require('automation.manage','projectId')
export class ProjectAutomation extends RuleRoutes {
  constructor(@Inject(AutomationRules) rules:AutomationRules,@Inject(AutomationJournal) journal:AutomationJournal,
    @Inject(AutomationIncoming) incoming:AutomationIncoming,@Inject(Projects) private readonly projects:Projects,
    @Inject(AutomationUsage) private readonly usage:AutomationUsage){super(rules,journal,incoming);}
  @Get('examples')
  @Require('project.view','projectId')
  @ApiResponse(z.array(automationTemplateSchema))
  examples(@ApiQuery(empty) query:unknown) {
    if (!demoMode()) throw new ApiError(404,'NOT_FOUND','Resource not found');
    parse(empty,query);
    return templates;
  }
  @Get('usage') @ApiResponse(automationProjectUsageSchema)
  current(@Req() req:ActorRequest,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.usage.project(req.scope!.projectId!);
  }
  @Put('limits') @ApiResponse(automationProjectUsageSchema) @ApiAdditionalResponse(409)
  limits(@Req() req:ActorRequest,@ApiBody(automationProjectLimitsSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.usage.configureProject(req.actor,req.scope!.projectId!,parse(automationProjectLimitsSchema,body));
  }
  @Get('context') @ApiResponse(projectResultSchema)
  context(@Req() req:ActorRequest,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.projects.detail(req.actor,req.scope!.projectId!,undefined,'automation.manage');
  }
}
@Controller('admin/automation') @Require('automation.admin')
export class AdminAutomation extends RuleRoutes {
  constructor(@Inject(AutomationRules) rules:AutomationRules,@Inject(AutomationJournal) journal:AutomationJournal,
    @Inject(AutomationIncoming) incoming:AutomationIncoming,@Inject(AutomationUsage) private readonly usage:AutomationUsage){super(rules,journal,incoming);}
  @Get('usage') @ApiResponse(automationUsageSchema)
  current(@ApiQuery(empty) query:unknown){parse(empty,query);return this.usage.current();}
  @Put('limits') @ApiResponse(automationUsageSchema) @ApiAdditionalResponse(409)
  limits(@Req() req:ActorRequest,@ApiBody(automationLimitsSchema) body:unknown,@ApiQuery(empty) query:unknown){
    parse(empty,query);return this.usage.configure(req.actor,parse(automationLimitsSchema,body));
  }
}
