import {Inject,Injectable,Module} from '@nestjs/common';
import {idSchema,teamPageSchema,teamProfileSchema,teamSearchSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService} from '../../core';
import {featureModule as TeamsModule,Teams} from '../teams';
import {entityTool} from './entity-access';
import {type TaskcupTool} from './tools';

@Injectable()
export class TeamTools {
  readonly tools:TaskcupTool[];
  constructor(@Inject(AccessService) access:AccessService,@Inject(Teams) teams:Teams){
    this.tools=[
      entityTool(access,{name:'lookupTeams',group:'read',action:'teams.view',input:teamSearchSchema,output:teamPageSchema,
        description:'Find active teams by name for the Team field. Pass the returned id in extensions.team when creating or editing an issue.',
        run:(actor,input)=>teams.list(actor,input)}),
      entityTool(access,{name:'getTeam',group:'read',action:'teams.view',input:z.object({teamId:idSchema}).strict(),output:teamProfileSchema,
        description:'Read an active team with its first page of members.',
        run:(actor,{teamId})=>teams.profile(actor,teamId)}),
    ];
  }
}

@Module({imports:[TeamsModule],providers:[TeamTools],exports:[TeamTools]})
export class TeamToolsModule {}
