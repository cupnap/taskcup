import {dashboardParallelGadgets} from '@taskcup/shared';
import {RequestAdmission} from '../../core/request-admission';

export const userSlots = 4;
export const gadgetSlots = Math.min(userSlots - 1, dashboardParallelGadgets);

export class QueryAdmission extends RequestAdmission {
  constructor(capacity: number) {
    super(capacity,{ownerSlots:userSlots,secondarySlots:gadgetSlots});
  }
}
