import {Module} from '@nestjs/common';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {SecretsModule} from '../secrets';
import {ChatAutomation} from './automation';
import {ChatBot} from './bot';
import {ChatAdministration,ChatProfile,ChatProjectSettings} from './controllers';
import {ChatDeliveryJournal} from './delivery-journal';
import {ChatDelivery} from './delivery';
import {ChatDeliveryQueue} from './delivery-queue';
import {ChatDirectory} from './directory';
import {ChatEnqueue} from './enqueue';
import {ChatProviderRateLimit} from './rate-limit';
import {ChatRetention} from './retention';
import {ChatSlackController,ChatSlackOAuthController} from './slack';
import {ChatSlackProvider} from './slack-provider';
import {ChatSlackUnfurls,ChatSlackUnfurlRetention} from './slack-unfurls';
import {ChatSubscriptions} from './subscriptions';
import {ChatTeamsController} from './teams';
import {ChatTeamsManifest,ChatTeamsTab} from './teams-manifest';
import {ChatTeamsHttp,ChatTeamsJwt} from './teams-protocol';
import {ChatTeamsProvider} from './teams-provider';
import {CHAT_TRANSPORTS} from './transport';

@Module({
  imports:[IssuesModule,QueryModule,SecretsModule],
  controllers:[ChatAdministration,ChatProfile,ChatProjectSettings,ChatSlackController,ChatSlackOAuthController,
    ChatTeamsController,ChatTeamsManifest,ChatTeamsTab,ChatDeliveryJournal],
  providers:[ChatDirectory,ChatSubscriptions,ChatBot,ChatDeliveryQueue,ChatEnqueue,ChatDelivery,ChatRetention,ChatAutomation,
    ChatTeamsHttp,ChatTeamsJwt,ChatTeamsProvider,ChatSlackProvider,ChatSlackUnfurls,ChatSlackUnfurlRetention,ChatProviderRateLimit,
    {provide:CHAT_TRANSPORTS,inject:[ChatTeamsProvider,ChatSlackProvider],
      useFactory:(teams:ChatTeamsProvider,slack:ChatSlackProvider)=>({teams,slack})}],
})
export class featureModule {}
