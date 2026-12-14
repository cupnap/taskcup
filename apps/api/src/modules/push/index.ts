import {Module} from '@nestjs/common';
import {featureModule as IssuesModule} from '../issues';
import {SecretsModule} from '../secrets';
import {PushController} from './controller';
import {PushDelivery} from './delivery';
import {PushDetails} from './details';
import {PushDevices} from './devices';
import {PushEnqueue} from './enqueue';
import {PushKeys} from './keys';
import {OfflineAccess,OfflineController} from './offline';
import {PushAdminController,PushSettings} from './policy';
import {PushRetention} from './retention';

@Module({
  imports:[IssuesModule,SecretsModule],
  controllers:[PushController,OfflineController,PushAdminController],
  providers:[PushDevices,PushKeys,PushEnqueue,PushDelivery,PushRetention,OfflineAccess,PushDetails,PushSettings],
})
export class featureModule {}
