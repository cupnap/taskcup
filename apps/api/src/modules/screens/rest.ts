import {Delete, Get, HttpCode, Inject, Post, Put, Req} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {taskcupPipeline,
  idSchema, nameSchema, screenAssignmentSchema, screenEntryInputSchema, screenEntrySaveSchema, screenEntrySchema,
  screenEntryUpdateSchema, screenFieldSchema, screenTabSchema, screenVersionSchema, type Screen,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, Require, UnscopedParams, parse, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {emptyRestQuery, restNotFound, restPage, restPageInput, restPageQuery, restPageSchema, RestProjectScopeErrors, RestV3} from '../../core/rest-api';
import {ScreenConfiguration} from './configuration';

const id = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
const routes = z.enum(['screens','screenscheme','issuetypescreenscheme']);
const kinds = {screens:'screens',screenscheme:'screen-schemes',issuetypescreenscheme:'type-screen-schemes'} as const;
const versionQuery = z.object({version:taskcupPipeline(taskcupPipeline(z.string().regex(/^\d{1,10}$/).transform(Number)).pipe(screenVersionSchema)).optional()}).strict();
const tabBody = z.object({name:nameSchema,version:screenVersionSchema.optional()}).strict();
const tabResult = screenTabSchema.pick({id:true,name:true});
const field = z.object({id:screenFieldSchema,name:z.string()}).strict();
const fieldBody = z.object({fieldId:screenFieldSchema,version:screenVersionSchema.optional()}).strict();
const screenPath = 'screens/:restScreenId/tabs';

function kind(req: ActorRequest) {
  return kinds[parse(routes,req.path.split('/')[4]?.toLowerCase())];
}
function screenTab(screen: Screen, id: string) {
  const tab = screen.tabs.find(tab=>tab.id === id);
  if (!tab) throw restNotFound();
  return tab;
}
function staleScreen() {
  return new ApiError(409,'CONFLICT','Screen configuration has changed');
}

@RestV3('')
@Require('screens.manage')
export class RestScreenCatalogue {
  constructor(@Inject(ScreenConfiguration) private readonly screens: ScreenConfiguration) {}

  @Get(routes.options)
  @ApiResponse(restPageSchema(screenEntrySchema))
  async list(@Req() req: ActorRequest,@ApiQuery(restPageQuery) query: unknown) {
    const page = parse(restPageQuery,query);
    return restPage(await this.screens.list(kind(req),restPageInput(page)),page.maxResults);
  }

  @Post(routes.options)
  @ApiResponse(screenEntrySaveSchema)
  create(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(screenEntryInputSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.screens.save(req.actor,kind(req),body);
  }

  @Get(routes.options.map(path=>path + '/:restScreenEntryId'))
  @UnscopedParams('restScreenEntryId')
  @ApiResponse(screenEntrySchema)
  get(@Req() req: ActorRequest,@ApiParam('restScreenEntryId',id) entryId: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.screens.get(kind(req),parse(id,entryId));
  }

  @Put(routes.options.map(path=>path + '/:restScreenEntryId'))
  @UnscopedParams('restScreenEntryId')
  @ApiResponse(screenEntrySaveSchema)
  update(@Req() req: ActorRequest,@ApiParam('restScreenEntryId',id) entryId: string,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(screenEntryUpdateSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.screens.save(req.actor,kind(req),body,parse(id,entryId));
  }

  @Delete(routes.options.map(path=>path + '/:restScreenEntryId'))
  @UnscopedParams('restScreenEntryId')
  @HttpCode(204)
  async remove(@Req() req: ActorRequest,@ApiParam('restScreenEntryId',id) entryId: string,@ApiQuery(versionQuery) query: unknown) {
    const key = parse(id,entryId);
    const entryKind = kind(req);
    const {version} = parse(versionQuery,query);
    const expected = version ?? (await this.screens.get(entryKind,key)).version;
    await this.screens.remove(req.actor,entryKind,key,expected);
  }

  @Get(screenPath)
  @UnscopedParams('restScreenId')
  @ApiResponse(tabResult.array())
  async tabs(@ApiParam('restScreenId',id) screenId: string,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const screen = await this.getScreen(screenId);
    return screen.tabs.map(({id,name})=>({id,name}));
  }

  @Post(screenPath)
  @UnscopedParams('restScreenId')
  @ApiResponse(tabResult)
  async createTab(@Req() req: ActorRequest,@ApiParam('restScreenId',id) screenId: string,
    @ApiQuery(emptyRestQuery) query: unknown,@ApiBody(tabBody) input: unknown) {
    parse(emptyRestQuery,query);
    const {name,version} = parse(tabBody,input);
    const tab = {id:randomUUID(),name,fields:[]};
    await this.change(req,screenId,version,screen=>({...screen,tabs:[...screen.tabs,tab]}));
    return {id:tab.id,name};
  }

  @Put(screenPath + '/:restTabId')
  @UnscopedParams('restScreenId','restTabId')
  @ApiResponse(tabResult)
  async updateTab(@Req() req: ActorRequest,@ApiParam('restScreenId',id) screenId: string,@ApiParam('restTabId',id) tabId: string,
    @ApiQuery(emptyRestQuery) query: unknown,@ApiBody(tabBody) input: unknown) {
    parse(emptyRestQuery,query);
    const {name,version} = parse(tabBody,input);
    const target = parse(id,tabId);
    await this.change(req,screenId,version,screen=>{
      screenTab(screen,target);
      return {...screen,tabs:screen.tabs.map(tab=>tab.id === target ? {...tab,name} : tab)};
    });
    return {id:target,name};
  }

  @Delete(screenPath + '/:restTabId')
  @UnscopedParams('restScreenId','restTabId')
  @HttpCode(204)
  async deleteTab(@Req() req: ActorRequest,@ApiParam('restScreenId',id) screenId: string,@ApiParam('restTabId',id) tabId: string,
    @ApiQuery(versionQuery) query: unknown) {
    const {version} = parse(versionQuery,query);
    const target = parse(id,tabId);
    await this.change(req,screenId,version,screen=>{
      const tab = screenTab(screen,target);
      return {...screen,tabs:screen.tabs.filter(item=>item.id !== target),required:screen.required.filter(field=>!tab.fields.includes(field))};
    });
  }

  @Get(screenPath + '/:restTabId/fields')
  @UnscopedParams('restScreenId','restTabId')
  @ApiResponse(field.array())
  async fields(@ApiParam('restScreenId',id) screenId: string,@ApiParam('restTabId',id) tabId: string,
    @ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    const tab = screenTab(await this.getScreen(screenId),parse(id,tabId));
    return tab.fields.map(id=>({id,name:id}));
  }

  @Post(screenPath + '/:restTabId/fields')
  @UnscopedParams('restScreenId','restTabId')
  @ApiResponse(field)
  async addField(@Req() req: ActorRequest,@ApiParam('restScreenId',id) screenId: string,@ApiParam('restTabId',id) tabId: string,
    @ApiQuery(emptyRestQuery) query: unknown,@ApiBody(fieldBody) input: unknown) {
    parse(emptyRestQuery,query);
    const target = parse(id,tabId);
    const {fieldId,version} = parse(fieldBody,input);
    await this.change(req,screenId,version,screen=>{
      screenTab(screen,target);
      return {...screen,tabs:screen.tabs.map(tab=>tab.id === target ? {...tab,fields:[...tab.fields,fieldId]} : tab)};
    });
    return {id:fieldId,name:fieldId};
  }

  @Delete(screenPath + '/:restTabId/fields/:restFieldId')
  @UnscopedParams('restScreenId','restTabId','restFieldId')
  @HttpCode(204)
  async removeField(@Req() req: ActorRequest,@ApiParam('restScreenId',id) screenId: string,@ApiParam('restTabId',id) tabId: string,
    @ApiParam('restFieldId',screenFieldSchema) rawFieldId: string,@ApiQuery(versionQuery) query: unknown) {
    const {version} = parse(versionQuery,query);
    const target = parse(id,tabId);
    const fieldId = parse(screenFieldSchema,rawFieldId);
    await this.change(req,screenId,version,screen=>{
      if (!screenTab(screen,target).fields.includes(fieldId)) throw restNotFound();
      return {...screen,tabs:screen.tabs.map(tab=>tab.id === target ? {...tab,fields:tab.fields.filter(id=>id !== fieldId)} : tab),
        required:screen.required.filter(id=>id !== fieldId)};
    });
  }

  private getScreen(screenId: string) {
    return this.screens.get('screens',parse(id,screenId)) as Promise<Screen>;
  }

  private async change(req: ActorRequest,screenId: string,version: number | undefined,change: (screen: Screen)=>Screen) {
    const screen = await this.getScreen(screenId);
    if (version !== undefined && screen.version !== version) throw staleScreen();
    const {id,...input} = change(screen);
    await this.screens.save(req.actor,'screens',input,id);
  }
}

@RestV3('project/:projectIdOrKey/issuetypescreenscheme')
@RestProjectScopeErrors()
@Require('screens.configure','projectIdOrKey')
export class RestProjectScreenScheme {
  constructor(@Inject(ScreenConfiguration) private readonly screens: ScreenConfiguration) {}

  @Get()
  @ApiResponse(screenAssignmentSchema)
  get(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.screens.assignment(req.scope!.projectId!);
  }

  @Put()
  @ApiResponse(screenAssignmentSchema)
  assign(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(screenAssignmentSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.screens.assign(req.actor,req.scope!.projectId!,parse(screenAssignmentSchema,body));
  }
}
