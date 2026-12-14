import {Module} from '@nestjs/common';
import {featureModule as IssuesModule} from '../issues';
import {registerExtraFields} from './fields';
import {IssueParticipationController,IssueVoting,RestIssueVotesController} from './participation';
import {
  AppPropertiesController, EntityProperties, IssuePropertiesController, ProjectPropertiesController, RestIssuePropertiesController,
  UserPropertiesController,
} from './properties';
import {RemoteLinks, RemoteLinksController} from './remote-links';
import {IssueExtras} from './service';
import './query';

registerExtraFields();

@Module({
  imports: [IssuesModule],
  controllers: [
    IssueParticipationController, RestIssueVotesController, IssuePropertiesController, ProjectPropertiesController, RestIssuePropertiesController,
    UserPropertiesController, AppPropertiesController, RemoteLinksController,
  ],
  providers: [IssueExtras, IssueVoting, EntityProperties, RemoteLinks],
  exports: [EntityProperties,RemoteLinks],
})
export class featureModule {}

export {EntityProperties,RemoteLinks};
export {presentRemoteLinks,registerRemoteLinkPresenter} from './remote-links';
