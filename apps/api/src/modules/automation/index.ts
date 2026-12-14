import {AutomationAccount} from './account';
import {Module} from '@nestjs/common';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {featureModule as MailModule} from '../mail';
import {AutomationTriggersModule} from './triggers';
import {AutomationWorker} from './worker';
import {AutomationNotices} from './notices';
import {RuleInterpreter} from './interpreter';
import {ProjectsModule} from '../projects';
import {AdminAutomation,ProjectAutomation} from './controllers';
import {AutomationJournal} from './journal';
import {AutomationRules} from './rules';
import {AutomationUsage} from './usage';
import {AutomationRetentionController,AutomationRunRetention} from './retention';
import {featureModule as IssueExtrasModule} from '../issue-extras';
import {AutomationIncoming,AutomationWebhookController} from './incoming';
import {AutomationDomainModule} from './domain';
import {AutomationOutgoingModule} from './outgoing';
import {featureModule as BoardsModule} from '../boards';

@Module({imports:[ProjectsModule,IssuesModule,QueryModule,MailModule,BoardsModule,AutomationTriggersModule,IssueExtrasModule,AutomationDomainModule,AutomationOutgoingModule],
  controllers:[ProjectAutomation,AdminAutomation,AutomationWebhookController,AutomationRetentionController],
  providers:[AutomationAccount,AutomationRules,AutomationJournal,AutomationUsage,AutomationWorker,RuleInterpreter,AutomationNotices,AutomationIncoming,
    AutomationRunRetention],exports:[AutomationRules]})
export class featureModule {}

export {registerAutomationAction,type AutomationActionContext,type AutomationAction} from './registry';
export {registerAutomationTrigger,validateAutomationTrigger} from './triggers';
export {registerAutomationDeferredResult} from './registry';
export {AutomationRules,ruleQueries} from './rules';
export {registerAutomationFormAnswers} from './event-values';
export {readableAutomationRuns} from './visibility';
