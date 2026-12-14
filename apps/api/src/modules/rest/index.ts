import {Get, Inject, Module} from '@nestjs/common';
import {z} from 'zod';
import {urlCheck} from '@taskcup/shared';
import {Database, Require, parse} from '../../core';
import {ApiQuery, ApiResponse} from '../../core/api-schema';
import {emptyRestQuery, RestV3} from '../../core/rest-api';
import {siteBaseUrl} from '../../core/site-settings';

import {featureModule as ComponentsModule} from '../components';
import {featureModule as IssueExtrasModule} from '../issue-extras';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as QueryModule} from '../query';
import {RestIssueSearch,RestUserSearch} from './search';
import {ProjectsModule} from '../projects';
import {featureModule as ReleasesModule} from '../releases';
import {RestProjectCollections, RestProjectComponents, RestProjectDirectory, RestProjectProperties, RestProjectVersions} from './projects';
import './backfills';

const serverInfo = z.object({
  baseUrl:z.string().check(urlCheck), serverTitle:z.string(), deploymentType:z.literal('Server'),
}).strict();

@RestV3('serverInfo')
class ServerInformation {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Get()
  @Require('account.self')
  @ApiResponse(serverInfo)
  async info(@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return {baseUrl:await siteBaseUrl(this.db.pool),serverTitle:'Taskcup',deploymentType:'Server' as const};
  }
}

@Module({
  imports:[IssuesModule,QueryModule,ComponentsModule,IssueExtrasModule,ProjectsModule,ReleasesModule],
  controllers:[RestIssueSearch,RestUserSearch,ServerInformation,RestProjectDirectory,RestProjectCollections,RestProjectComponents,RestProjectVersions,RestProjectProperties],
})
export class featureModule {}
