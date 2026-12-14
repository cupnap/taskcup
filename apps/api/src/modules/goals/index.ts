import {Module} from '@nestjs/common';
import {featureModule as MailModule} from '../mail';
import {ProjectsModule} from '../projects';
import {GoalHomeController, ProjectGoalsController, ProjectStatusUpdatesController} from './controllers';
import {GoalNotices} from './notices';
import {GoalUpdateRetention} from './retention';
import {Goals} from './service';
import {HomeProjectController} from './home-project-controller';
import {HomeProjects} from './home-projects';
import {GoalSchedule, GoalScheduleController, GoalScheduleWorker} from './schedule';
import {GoalScheduleNotices} from './schedule-notices';
import './query';
export {admitsHomeProjects, homeProjectVisibility} from './home-project-access';

@Module({
  imports: [ProjectsModule, MailModule],
  controllers: [GoalHomeController, ProjectGoalsController, ProjectStatusUpdatesController, HomeProjectController, GoalScheduleController],
  providers: [Goals, GoalNotices, GoalUpdateRetention, HomeProjects, GoalSchedule, GoalScheduleWorker, GoalScheduleNotices],
})
export class featureModule {}
