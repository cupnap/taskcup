import {Module} from '@nestjs/common';
import {MfaModule} from '../mfa';
import {ScimController} from './scim';
import {DirectoryAuthentication,DirectorySignInRetention,DirectorySignInController} from './sign-in';
import {NestedGroupsController} from './groups';
import {SecretsModule} from '../secrets';
import {DirectorySourcesController} from './sources';
import {DirectorySnapshotStore} from './snapshot';
import {DirectorySyncWorker,DirectoryTransport} from './worker';
import {DirectoryRecords} from './records';

@Module({
  imports:[SecretsModule,MfaModule],
  controllers:[NestedGroupsController,DirectorySourcesController,DirectorySignInController,ScimController],
  providers:[DirectoryRecords,DirectorySnapshotStore,DirectorySyncWorker,DirectoryAuthentication,DirectorySignInRetention,
    DirectoryTransport],
  exports:[DirectoryAuthentication],
})
export class featureModule {}
export {DirectoryAuthentication,bindDirectoryFactor,directoryPasswordTimeoutMs} from './sign-in';
