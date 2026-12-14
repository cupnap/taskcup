import {Inject, Injectable} from '@nestjs/common';
import {idSchema, type Actor} from '@taskcup/shared';
import {parse} from '../../core';
import {Plans} from './service';
import {PlanWorkItems} from './work-items';

@Injectable()
export class PlanEmbedSource {
  constructor(
    @Inject(Plans) private readonly plans:Plans,
    @Inject(PlanWorkItems) private readonly workItems:PlanWorkItems,
  ) {}

  // The embedding transport supplies an admitted reader and owns its framing policy.
  async read(actor:Actor, planId:string, scenarioId?:string, signal?:AbortSignal) {
    const id = parse(idSchema,planId);
    const scenario = parse(idSchema.optional(),scenarioId);
    const plan = await this.plans.require(actor,id);
    const {items,nextCursor} = await this.workItems.page(actor,id,{limit:50,scenarioId:scenario},signal);
    return {id,name:plan.name,truncated:nextCursor !== null,items:items.map(({key,title,start,end}) => ({key,title,start,end}))};
  }
}
