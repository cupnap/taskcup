import {Inject,Injectable,Module} from '@nestjs/common';
import {createWorklogSchema,issueKeySchema,pageResultSchema,pageSchema,worklogSchema} from '@taskcup/shared';
import {z} from 'zod';
import {featureModule as WorklogModule,Worklogs} from '../worklog';
import {taskcupTool,type TaskcupTool} from './tools';

const issue=z.object({issueKey:issueKeySchema});

@Injectable()
export class WorklogTools {
  readonly tools:TaskcupTool[];
  constructor(@Inject(Worklogs) worklogs:Worklogs){
    this.tools=[
      taskcupTool({group:'write',action:'worklog.add',idempotent:false,destructive:false,name:'addWorklogToIssue',output:worklogSchema,
        description:'Log time spent on an issue. seconds is the duration, startedAt the ISO start time; adjustment changes the remaining estimate.',
        input:createWorklogSchema.extend({issueKey:issueKeySchema}),
        run:(actor,{issueKey,...fields})=>worklogs.add(actor,{key:issueKey},fields)}),
      taskcupTool({group:'read',action:'issue.view',idempotent:true,name:'getIssueWorklogs',output:pageResultSchema(worklogSchema),
        description:'List the work logged on a visible issue, newest first. Use nextCursor to read more.',
        input:issue.merge(pageSchema).strict(),
        run:(actor,{issueKey,...page})=>worklogs.list(actor,{key:issueKey},page)}),
    ];
  }
}

@Module({imports:[WorklogModule],providers:[WorklogTools],exports:[WorklogTools]})
export class WorklogToolsModule {}
