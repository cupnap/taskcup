import {Module} from '@nestjs/common';
import {DemoCleanup} from './cleanup';
import {DemoVisits} from './visits';

@Module({providers:[DemoVisits, DemoCleanup]})
export class featureModule {}
export {registerDemoHttp} from './http';
export {DemoCleanup} from './cleanup';
