import {Controller, Get, Header, Inject, Module} from '@nestjs/common';
import {aboutSchema, aboutSystemSchema, type About, type AboutSystem} from '@taskcup/shared';
import {z} from 'zod';
import {Database, parse, Require} from '../../core';
import {ApiAdditionalResponse, ApiQuery, ApiResponse} from '../../core/api-schema';
import {ClusterMembership} from '../../core/cluster';
import {releaseName} from '../../core/cluster-heartbeat';

const empty = z.object({}).strict();
const versionOf = (release:string) => release==='development' ? null : release;

function releaseDate() {
  const value = Date.parse(process.env.TASKCUP_RELEASE_DATE ?? '');
  return Number.isNaN(value) ? null : new Date(value).toISOString();
}

@Controller()
class AboutController {
  constructor(
    @Inject(ClusterMembership) private readonly cluster: ClusterMembership,
    @Inject(Database) private readonly db: Database,
  ) {}

  @Get('about') @Require('about.view') @Header('Cache-Control','no-store')
  @ApiResponse(aboutSchema)
  about(@ApiQuery(empty) input: unknown): About {
    parse(empty,input);
    return {version:versionOf(releaseName()),releasedAt:releaseDate()};
  }

  @Get('admin/about') @Require('about.system') @Header('Cache-Control','no-store')
  @ApiResponse(aboutSystemSchema) @ApiAdditionalResponse(503)
  async system(@ApiQuery(empty) input: unknown): Promise<AboutSystem> {
    parse(empty,input);
    const {nodes,database} = await this.cluster.snapshot();
    const {rows:[latest]} = await this.db.pool.query<{at:Date|null}>('SELECT max(applied_at) AS at FROM taskcup_migrations');
    return {
      servers:nodes.map(({release,state})=>({version:versionOf(release),state})),
      database:{...database,updatedAt:latest?.at?.toISOString() ?? null},
    };
  }
}

@Module({controllers:[AboutController]})
export class featureModule {}
