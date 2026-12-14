import {Module} from '@nestjs/common';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {LinkedCalendar} from './calendar';
import {IssueExternalLinksController, ProjectPagesController} from './controllers';
import {LinkEmbedFrameController} from './embed-frame';
import {FeedDownloadController, LinkedFeeds, PersonalFeedController} from './feeds';
import {LinkedSheets} from './sheets';
import {ExternalLinks} from './service';
import {LinkPreviewQueue} from './preview-queue';
import {LinkPreviewSettingsController, LinkPreviewSettingsStore} from './preview-settings';
import './backfill';
import './query';

@Module({
  imports: [IssuesModule, QueryModule],
  controllers: [
    IssueExternalLinksController, ProjectPagesController, LinkEmbedFrameController, PersonalFeedController, FeedDownloadController,
    LinkPreviewSettingsController,
  ],
  providers: [ExternalLinks, LinkPreviewQueue, LinkPreviewSettingsStore, LinkedFeeds, LinkedCalendar, LinkedSheets],
  exports: [ExternalLinks],
})
export class featureModule {}
export {ExternalLinks};
