import {Module} from '@nestjs/common';
import {featureModule as QueryModule} from '../query';
import {SecretsModule} from '../secrets';
import {featureModule as WebhookModule} from '../webhooks';
import {OAuthWebhooks} from './hooks';
import {ManagementModule} from './management';
import {ProtocolModule} from './protocol';
import {PeerModule} from './peers';

@Module({imports:[PeerModule,ProtocolModule,ManagementModule,WebhookModule,QueryModule,SecretsModule],controllers:[OAuthWebhooks]})
export class featureModule {}

export {availableTaskcupPeerSql} from './peer-state';
export {readPeerIssueCredential} from './peer-credential';
