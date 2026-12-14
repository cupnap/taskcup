import {Controller,Delete,Get,Header,HttpCode,Inject,Patch,Post,Req} from '@nestjs/common';
import {idSchema,pushConfigurationSchema,pushDeliveryDetailsSchema,pushDeviceSchema,pushRegistrationSchema,pushUpdateSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse,Require,SessionOnly,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {PushDevices} from './devices';
import {PushDetails} from './details';

const empty = z.object({}).strict();

@Controller('notifications/push')
@SessionOnly()
export class PushController {
  constructor(@Inject(PushDevices) private readonly devices:PushDevices,@Inject(PushDetails) private readonly details:PushDetails) {}

  @Get()
  @Require('push.view')
  @Header('Cache-Control','no-store')
  @ApiResponse(pushConfigurationSchema)
  configuration(@Req() req:ActorRequest,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.devices.configuration(req.actor);
  }

  @Get('deliveries/:pushDeliveryId')
  @Require('push.view')
  @UnscopedParams('pushDeliveryId')
  @Header('Cache-Control','no-store')
  @ApiResponse(pushDeliveryDetailsSchema)
  @ApiAdditionalResponse(404)
  delivery(@Req() req:ActorRequest,@ApiParam('pushDeliveryId',idSchema) id:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.details.read(req.actor,parse(idSchema,id));
  }

  @Post()
  @Require('push.manage')
  @Header('Cache-Control','no-store')
  @ApiResponse(pushDeviceSchema)
  register(@Req() req:ActorRequest,@ApiQuery(empty) query:unknown,@ApiBody(pushRegistrationSchema) body:unknown) {
    parse(empty,query);
    return this.devices.register(req.actor,parse(pushRegistrationSchema,body));
  }

  @Patch(':pushDeviceId')
  @Require('push.manage')
  @UnscopedParams('pushDeviceId')
  @Header('Cache-Control','no-store')
  @ApiResponse(pushDeviceSchema)
  update(@Req() req:ActorRequest,@ApiParam('pushDeviceId',idSchema) id:unknown,
    @ApiQuery(empty) query:unknown,@ApiBody(pushUpdateSchema) body:unknown) {
    parse(empty,query);
    return this.devices.update(req.actor,parse(idSchema,id),parse(pushUpdateSchema,body));
  }

  @Delete(':pushDeviceId')
  @Require('push.manage')
  @UnscopedParams('pushDeviceId')
  @HttpCode(204)
  @ApiResponse(z.void())
  async remove(@Req() req:ActorRequest,@ApiParam('pushDeviceId',idSchema) id:unknown,
    @ApiQuery(empty) query:unknown,@ApiBody(empty) body:unknown) {
    parse(empty,query);
    parse(empty,body === undefined ? {} : body);
    await this.devices.remove(req.actor,parse(idSchema,id));
  }
}
