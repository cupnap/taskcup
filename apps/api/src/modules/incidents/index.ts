import {Module} from '@nestjs/common';
import {Database} from '../../core';
import {siteOutbound} from '../../core/outbound';
import {featureModule as IssueExtrasModule} from '../issue-extras';
import {featureModule as IssuesModule} from '../issues';
import {SecretsModule} from '../secrets';
import {featureModule as EcosystemJobsModule} from '../ecosystem-jobs';
import {IncidentConnections,IncidentConnectionsController} from './connections';
import {IncidentExternalLinks} from './external-links';
import {IncidentImport} from './import-alert';
import {IncidentHookController,IncidentReceiptRetention} from './receipt';
import {SentryStatus} from './sentry';
import {SentryBindingController} from './sentry-binding';
import {ZoomMeetings,ZoomMeetingsController} from './zoom-meetings';
import {ZoomConfiguration,ZoomSettingsController} from './zoom-settings';
import {ZoomProvider} from './zoom-provider';
import {ZoomAuthorization,ZoomAuthorizationCallbackController,ZoomAuthorizeController} from './zoom-authorization';
import {ZoomExpiry} from './zoom-expiry';
import './zoom-query';

@Module({
  imports:[IssuesModule,IssueExtrasModule,SecretsModule,EcosystemJobsModule],
  controllers:[IncidentConnectionsController,IncidentHookController,IncidentExternalLinks,SentryBindingController,
    ZoomMeetingsController,ZoomSettingsController,ZoomAuthorizeController,ZoomAuthorizationCallbackController],
  providers:[IncidentConnections,IncidentImport,IncidentReceiptRetention,SentryStatus,ZoomConfiguration,ZoomMeetings,ZoomAuthorization,ZoomExpiry,
    {provide:ZoomProvider,useFactory:(db:Database)=>new ZoomProvider(siteOutbound(db.pool)),inject:[Database]},
  ],
})
export class featureModule {}
