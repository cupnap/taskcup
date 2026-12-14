import {Controller,Get,Header,Inject,Post,Req,Res} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import {taskcupPipeline, urlCheck,captchaChallengeSchema,collectorFormSubmissionSchema,formLinkSchema,formSubmissionResultSchema,formSubmissionSchema,idSchema} from '@taskcup/shared';
import type {Request,Response} from 'express';
import {z} from 'zod';
import {Public,UnscopedParams,parse} from '../../core';
import {publicRequestLocale} from '../../core/request-locale';
import {ApiAdditionalResponse,ApiBody,ApiMediaType,ApiParam,ApiQuery,ApiRequestHeaders,ApiResponse,ApiSecurity} from '../../core/api-schema';
import {PublicForms} from './public-intake';
import {collectorProofWorker,renderCollector} from './public-widget';
import {renderCollectorEmbed} from './collector-embed';

const empty=z.object({}).strict();
const formId=taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const proofGrant={'x-taskcup-collector':z.string().max(1024).describe('Grant from the current collector page on an allowed parent origin.')};

@Controller('forms/share/:shareFormId')
@Public()
export class PublicFormSharesController {
  constructor(@Inject(PublicForms) private readonly forms:PublicForms) {}

  @Get()
  @UnscopedParams('shareFormId')
  @ApiSecurity({},{cookieAuth:[]})
  @ApiResponse(formLinkSchema)
  @Header('Cache-Control','no-store')
  view(@Req() req:Request,@ApiParam('shareFormId',formId) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.view(parse(formId,id),req);
  }

  @Post('captcha')
  @UnscopedParams('shareFormId')
  @ApiResponse(captchaChallengeSchema)
  @ApiAdditionalResponse(404,429)
  @Header('Cache-Control','no-store')
  challenge(@Req() req:Request,@ApiParam('shareFormId',formId) id:unknown,@ApiBody(empty) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    parse(empty,body);
    return this.forms.challenge(parse(formId,id),req,'share');
  }

  @Post()
  @UnscopedParams('shareFormId')
  @ApiSecurity({},{cookieAuth:[]})
  @ApiResponse(formSubmissionResultSchema)
  @ApiAdditionalResponse(404,409,422,429)
  @Header('Cache-Control','no-store')
  submit(@Req() req:Request,@ApiParam('shareFormId',formId) id:unknown,@ApiBody(formSubmissionSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.submit(parse(formId,id),req,parse(formSubmissionSchema,body),'share');
  }
}

@Controller('forms/collector')
@Public({anonymous:true})
export class PublicFormCollectorController {
  constructor(@Inject(PublicForms) private readonly forms:PublicForms) {}

  @Get('proof.js')
  @ApiMediaType('application/javascript')
  @ApiResponse(z.string())
  @Header('Content-Type','application/javascript; charset=utf-8')
  @Header('Content-Security-Policy',"default-src 'none'")
  @Header('Cache-Control','public, max-age=300')
  proof() {
    return collectorProofWorker();
  }

  @Get(':collectorFormId/embed.js')
  @UnscopedParams('collectorFormId')
  @ApiRequestHeaders({referer:z.string().check(urlCheck).describe('Page on an allowed parent origin.')})
  @ApiMediaType('application/javascript')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(404)
  @Header('Content-Type','application/javascript; charset=utf-8')
  @Header('Cross-Origin-Resource-Policy','cross-origin')
  @Header('Cache-Control','no-store')
  @Header('Vary','Referer, Accept-Language')
  async embed(@Req() req:Request,@ApiParam('collectorFormId',formId) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {form,parent,buttonText,trigger,environment}=await this.forms.collectorPage(parse(formId,id),req);
    return renderCollectorEmbed({id:form.id,name:form.name,parent,buttonText,trigger,includePageUrl:environment.includes('pageUrl'),
      language:await publicRequestLocale(req)});
  }

  @Get(':collectorFormId')
  @UnscopedParams('collectorFormId')
  @ApiRequestHeaders({referer:z.string().check(urlCheck).describe('Origin of the exact allowed page embedding the collector.')})
  @ApiMediaType('text/html')
  @ApiResponse(z.string())
  @ApiAdditionalResponse(404)
  @Header('Content-Type','text/html; charset=utf-8')
  @Header('Cache-Control','no-store')
  async widget(
    @Req() req:Request,@Res({passthrough:true}) res:Response,
    @ApiParam('collectorFormId',formId) id:unknown,@ApiQuery(empty) query:unknown,
  ) {
    parse(empty,query);
    const page=await this.forms.collectorPage(parse(formId,id),req);
    const nonce=randomBytes(18).toString('base64');
    const language=await publicRequestLocale(req);
    res.removeHeader('X-Frame-Options');
    res.set({
      'Vary':'Referer, Accept-Language',
      'Content-Security-Policy':[
        "default-src 'none'","base-uri 'none'","form-action 'none'",
        "script-src 'nonce-"+nonce+"'","style-src 'nonce-"+nonce+"'",
        "connect-src 'self'","worker-src 'self'","sandbox allow-same-origin allow-scripts allow-forms",
        'frame-ancestors '+page.parent,
      ].join('; '),
    });
    return renderCollector({...page,language,nonce});
  }

  @Post(':collectorFormId/captcha')
  @UnscopedParams('collectorFormId')
  @ApiRequestHeaders(proofGrant)
  @ApiResponse(captchaChallengeSchema)
  @ApiAdditionalResponse(404,429)
  @Header('Cache-Control','no-store')
  challenge(@Req() req:Request,@ApiParam('collectorFormId',formId) id:unknown,@ApiBody(empty) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    parse(empty,body);
    return this.forms.challenge(parse(formId,id),req,'collector');
  }

  @Post(':collectorFormId/submit')
  @UnscopedParams('collectorFormId')
  @ApiRequestHeaders(proofGrant)
  @ApiResponse(formSubmissionResultSchema)
  @ApiAdditionalResponse(404,409,422,429)
  @Header('Cache-Control','no-store')
  submit(@Req() req:Request,@ApiParam('collectorFormId',formId) id:unknown,@ApiBody(collectorFormSubmissionSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.forms.submit(parse(formId,id),req,parse(collectorFormSubmissionSchema,body),'collector');
  }
}
