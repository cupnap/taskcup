import { Module } from '@nestjs/common';
import { webhookPayloadSchema } from '@taskcup/shared';
import { describeWebhook } from '../../core/api-schema';
import { featureModule as QueryModule } from '../query';
import { SecretsModule } from '../secrets';
import { GlobalWebhooks, ProjectWebhooks } from './controllers';
import { WebhookEvents } from './events';
import { WebhookJournal } from './journal';
import { GlobalWebhookJournal, ProjectWebhookJournal } from './journal-controller';
import { WebhookRetention } from './retention';
import { OAuthWebhookRenewal } from './oauth-lease';
import { WebhookProjection } from './payload';
import { nodeWebhookVerifier, pythonWebhookVerifier, webhookSignatureHeader } from './signature';
import { WebhookSubscriptions } from './subscriptions';
import { WebhookWorker } from './worker';

describeWebhook('TaskcupEventV1', {
  schema:webhookPayloadSchema, signatureHeader:webhookSignatureHeader,
  description:'Verify HMAC-SHA256 on the timestamp, a dot and the exact raw request body. '
    + 'Accept one matching v1 signature within five minutes. During rotation the header includes both signatures. '
    + 'Use the event id for deduplication, including across retries. Issue fields are read with the delivery actor’s current permissions. '
    + 'Subscriptions with excludeBody send zero bytes and put the id and type in X-Taskcup-Event-Id and X-Taskcup-Event-Type. '
    + 'Verify the signature over the empty body and transport these event headers over HTTPS. '
    + 'Change values describe the transaction that published the event. '
    + 'Description and comment text is Markdown; descriptionDocument and bodyDocument carry the same content as a version 1 rich document.',
  examples:{node:nodeWebhookVerifier,python:pythonWebhookVerifier},
});

@Module({
  imports:[QueryModule,SecretsModule],
  controllers:[GlobalWebhooks,ProjectWebhooks,GlobalWebhookJournal,ProjectWebhookJournal],
  providers:[WebhookSubscriptions,WebhookProjection,WebhookEvents,WebhookWorker,WebhookJournal,WebhookRetention,OAuthWebhookRenewal],
  exports:[WebhookProjection,WebhookSubscriptions],
})
export class featureModule {}
export { WebhookSubscriptions };
export { webhookSignature } from './signature';
export { cancelPending, webhookSecret } from './subscriptions';
export { oauthWebhookGap,oauthWebhookLifetime,oauthWebhookReconnect } from './oauth-lease';

export {WebhookProjection, type PublicEventReference} from './payload';

export {scrubPurgedIssueWebhookBodies} from './purged-issues';
