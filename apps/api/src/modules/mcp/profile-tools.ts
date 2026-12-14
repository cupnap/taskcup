import {Inject,Injectable,Module} from '@nestjs/common';
import {accountPreferencesPatchSchema,accountPreferencesSchema,type Actor,type User} from '@taskcup/shared';
import {z} from 'zod';
import {featureModule as UsersModule,Users} from '../users';
import {taskcupTool,type TaskcupTool} from './tools';

const preferences=({theme,language,timeZone,keyboardShortcuts,increasedContrast}:User)=>
  accountPreferencesSchema.parse({theme,language,timeZone,keyboardShortcuts,increasedContrast});

@Injectable()
export class ProfileTools {
  readonly tools:TaskcupTool[];
  constructor(@Inject(Users) users:Users){
    this.tools=[
      taskcupTool({group:'read',action:'account.self',idempotent:true,name:'getMyPreferences',output:accountPreferencesSchema,
        description:'Read your own interface preferences: theme, language, time zone, keyboard shortcuts and increased contrast.',
        input:z.object({}).strict(),
        run:async(actor:Actor)=>preferences(await users.profile(actor))}),
      taskcupTool({group:'write',action:'account.self',idempotent:true,destructive:false,name:'editMyPreferences',output:accountPreferencesSchema,
        description:'Change your own interface preferences. Pass only the preferences to change. Changes apply immediately on every device with Taskcup open.',
        input:accountPreferencesPatchSchema,
        run:async(actor:Actor,input)=>preferences(await users.patchProfile(actor,input))}),
    ];
  }
}

@Module({imports:[UsersModule],providers:[ProfileTools],exports:[ProfileTools]})
export class ProfileToolsModule {}
