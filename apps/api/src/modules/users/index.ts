import {registeredPerson} from '../../core/selectable-people';
import { ApiAdditionalResponse, ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { ApiLimitRecovery, ManualReadQuota, ReadQuotaResults } from '../../core/api-admission';
import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Module,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  idSchema,
  searchPageSchema,
  passwordChangeSchema,
  profilePatchSchema,
  userPatchSchema,
  managedAccountSchema,
  ownProfileSchema,
  managedProfilePatchSchema,
  accountDeletionSchema,
  directoryPolicyPatchSchema,
  directoryPolicySchema,
  pageResultSchema,
  type Actor,
  type Page,
  type User,
} from '@taskcup/shared';
import {
  AccessService,
  ApiError,
  Database,
  holdsDirectoryAdministration,
  parse,
  UnscopedParams,
  Require,
  SessionOnly,
  type ActorRequest,
} from '../../core';
import { accountProofTransaction, checkAccountPassword, installPassword, Sessions, SessionsModule } from '../sessions';
export { hashPassword, invalidCredentials } from '../sessions';
import { byName, queryPage } from '../../core/pagination';
import {
  adminColumns, assertOtherSystemAdministrator, lockAccountChanges, lockRegisteredAccount, notFound, profileColumns,
  requireLiveAccountActor, revokeAccountAccess,
} from './account-state';
import { ManagedAccounts } from './managed';
import { ManagedAccountRetention } from './retention';
import { AccountDirectoryPolicy } from './directory-policy';
import { UserExport, userExportQuery } from './export';
import { PersonalDataReports } from './personal-data';
import { ProjectPeople } from './people';

export {adminMutationLock, notFound, profileColumns, publicColumns, requireLiveAccountActor, revokeAccountAccess} from './account-state';
export {readSiteAccessRequestPolicy} from './directory-policy';
export async function checkTimeZone(zone: string, connection: Pick<PoolClient, 'query'>) {
  if (!(await connection.query('SELECT 1 FROM pg_timezone_names WHERE name=$1', [zone])).rowCount)
    throw new ApiError(400, 'INVALID_INPUT', 'Unknown time zone');
}

function checkAvatar(avatar: string) {
  const [type, data] = avatar.split(',', 2);
  const bytes = Buffer.from(data!, 'base64');
  const valid = type === 'data:image/png;base64' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : type === 'data:image/jpeg;base64' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) throw new ApiError(400, 'INVALID_INPUT', 'Invalid avatar image');
}

@Injectable()
export class Users {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Sessions) private readonly sessions: Sessions,
  ) {}

  async withActions(user: User, actor: Actor) {
    const {avatar, ...profile} = user;
    return { ...profile, ...(avatar ? {avatar} : {}), actions: await this.access.availableGlobalActions(actor) };
  }

  async profile(actor: Actor) {
    const result = await this.db.pool.query<User>(
      'SELECT ' + profileColumns + ',avatar_data AS avatar FROM users WHERE id=$1',
      [actor.id],
    );
    if (!result.rows[0]) throw notFound();
    return this.withActions(result.rows[0], actor);
  }

  async patchProfile(actor: Actor, body: unknown) {
    if (actor.token?.serviceAccount) throw new ApiError(403, 'FORBIDDEN', 'A session administrator must manage service accounts');
    const {
      name, theme, language, timeZone, jobTitle, avatar, emailVisibility, profileVisibility,
      regionalFormats, regionalFormatsVersion, keyboardShortcuts, increasedContrast, legacyKeyboardPreferences,
    } = parse(profilePatchSchema, body);
    if (regionalFormats !== undefined && regionalFormatsVersion === undefined)
      throw new ApiError(400, 'INVALID_INPUT', 'A regional format change requires the profile revision');
    if (timeZone) await checkTimeZone(timeZone, this.db.pool);
    if (avatar) checkAvatar(avatar);
    const user = await this.db.transaction(async ({client, publish}) => {
      await requireLiveAccountActor(client, this.access, actor, 'account.self');
      const result = await client.query<User>(
        `UPDATE users SET name=CASE WHEN $2::text IS NULL OR EXISTS(SELECT FROM directory_sync_users WHERE user_id=users.id) THEN name ELSE $2 END,
          theme=coalesce($3,theme),language_preference=CASE WHEN $16 THEN $4 ELSE language_preference END,
          language_inherited=CASE WHEN $16 THEN $4::text IS NULL ELSE language_inherited END,
          time_zone=CASE WHEN $11 THEN $5 ELSE time_zone END,job_title=coalesce($6,job_title),
          avatar_data=CASE WHEN $7 THEN $8 ELSE avatar_data END,
          email_visibility=coalesce($9,email_visibility),profile_visibility=coalesce($10,profile_visibility),
          keyboard_shortcuts=coalesce($12,CASE WHEN NOT keyboard_shortcuts_set AND keyboard_shortcuts THEN $14::boolean END,keyboard_shortcuts),
          increased_contrast=coalesce($13,CASE WHEN NOT increased_contrast_set AND NOT increased_contrast THEN $15::boolean END,increased_contrast),
          keyboard_shortcuts_set=keyboard_shortcuts_set OR $12::boolean IS NOT NULL OR $14::boolean IS NOT NULL,
          increased_contrast_set=increased_contrast_set OR $13::boolean IS NOT NULL OR $15::boolean IS NOT NULL,
          regional_formats=CASE WHEN $17 THEN $18::jsonb ELSE regional_formats END,
          regional_formats_version=regional_formats_version+CASE WHEN $19::int IS NOT NULL THEN 1 ELSE 0 END
          WHERE id=$1 AND active AND ($19::int IS NULL OR regional_formats_version=$19)
          RETURNING ${profileColumns},avatar_data AS avatar`,
        [actor.id, name, theme, language, timeZone, jobTitle, avatar !== undefined, avatar, emailVisibility, profileVisibility, timeZone !== undefined,
          keyboardShortcuts, increasedContrast, legacyKeyboardPreferences?.keyboardShortcuts, legacyKeyboardPreferences?.increasedContrast,
          language !== undefined, regionalFormats !== undefined, regionalFormats, regionalFormatsVersion],
      );
      if (!result.rows[0] && regionalFormatsVersion !== undefined)
        throw new ApiError(409, 'CONFLICT', 'Profile settings have changed');
      if (!result.rows[0]) throw notFound();
      if (keyboardShortcuts !== undefined || increasedContrast !== undefined || legacyKeyboardPreferences)
        publish({type: 'identity.preferences.changed', payload: {userId: actor.id}});
      return result.rows[0];
    });
    return this.withActions(user, actor);
  }

  async changePassword(actor: Actor, body: unknown) {
    const input = parse(passwordChangeSchema, body);
    await accountProofTransaction(this.db, async tx => {
      if ((await tx.client.query('SELECT FROM directory_sync_users WHERE user_id=$1',[actor.id])).rowCount)
        return new ApiError(409,'DIRECTORY_READ_ONLY','Change this password in its directory');
      const account = await checkAccountPassword(tx.client,actor,input.currentPassword);
      if (account instanceof ApiError) return account;
      await installPassword(tx, actor.id, input.password);
      await tx.client.query('DELETE FROM account_links WHERE user_id=$1', [
        actor.id,
      ]);
      await this.sessions.revoke(tx, actor.id, actor.sessionId);
    });
  }

  async list(actor: Actor, query: unknown): Promise<Page<User>> {
    const page = parse(searchPageSchema, query);
    const fullDirectory = await this.access.can(actor, 'admin.users.manage');
    return queryPage<User>(
      this.db,
      {
        sql: `SELECT ${adminColumns} FROM users
        WHERE ${registeredPerson('users')}
          AND ($2 OR (NOT service_account AND NOT ${holdsDirectoryAdministration('users')}))
          AND ($1::text IS NULL OR strpos(lower(name),lower($1))>0 OR strpos(email,lower($1))>0)`,
        values: [page.q, fullDirectory],
      },
      page,
      byName,
    );
  }

  async update(id: string, body: unknown, actor?: Actor) {
    parse(idSchema, id);
    const changes = parse(userPatchSchema, body);
    return this.db.transaction(async (tx) => {
      await lockAccountChanges(tx.client, this.access);
      const manager = actor && await requireLiveAccountActor(tx.client, this.access, actor, 'permission-directory.users.admin');
      const current = await lockRegisteredAccount(tx.client, id);
      if (manager && !await this.access.can(manager, 'admin.users.manage', {}, tx.client, 'write')) {
        if (current.administrator || current.serviceAccount) throw notFound();
        if (changes.sysadmin !== undefined)
          throw new ApiError(403, 'FORBIDDEN', 'System administrator permission is required');
      }
      if (changes.sysadmin !== undefined && actor?.token)
        throw new ApiError(403, 'FORBIDDEN', 'Session required');
      if ((changes.sysadmin || changes.active!==undefined) && (await tx.client.query(
        'SELECT FROM directory_sync_users WHERE user_id=$1',[id])).rowCount)
        throw new ApiError(409,'DIRECTORY_READ_ONLY','This account is managed by its directory');
      if (current.deletionAt)
        throw new ApiError(409, 'CONFLICT', 'The account has a pending deletion');
      if (changes.sysadmin && (await tx.client.query('SELECT FROM policy_guests WHERE user_id=$1',[id])).rowCount)
        throw new ApiError(409,'CONFLICT','Remove guest access before granting system administration');
      if (current.serviceAccount && changes.sysadmin)
        throw new ApiError(400, 'INVALID_INPUT', 'Service accounts cannot be system administrators');
      const mayLoseManagement = current.active &&
        (changes.active === false || (current.sysadmin && changes.sysadmin === false));
      if (mayLoseManagement) await assertOtherSystemAdministrator(tx.client, current);
      const managed = mayLoseManagement ? await this.access.managedProjects(tx.client, id) : [];
      const result = await tx.client.query<User>(
        `UPDATE users SET active=coalesce($2,active),sysadmin=coalesce($3,sysadmin),
          activity_started_at=CASE WHEN $2 AND NOT active THEN now() ELSE activity_started_at END
          WHERE id=$1 RETURNING ${adminColumns}`,
        [id, changes.active ?? null, changes.sysadmin ?? null],
      );
      await this.access.assertManagers(tx.client, managed);
      if (changes.sysadmin !== undefined && changes.sysadmin !== current.sysadmin) {
        await this.access.systemRoleChanged(tx);
        if (manager) tx.publish({type:'security-detect.activity',payload:{id:manager.id,kind:'permissionChange',count:1}});
      }
      if (changes.active === false) await revokeAccountAccess(tx, id);
      if ((changes.active !== undefined && changes.active !== current.active) ||
          (changes.sysadmin !== undefined && changes.sysadmin !== current.sysadmin))
        tx.publish({type: 'identity.account.changed', payload: {userId: id, operation: 'state-updated'}});
      return result.rows[0]!;
    });
  }
}

@Require('account.self')
@Controller('profile')
class ProfileController {
  constructor(@Inject(Users) private readonly users: Users) {}
  // The account is one record; its access flags describe that same record.
  @Get() @ApiResponse(ownProfileSchema)
  @ReadQuotaResults(({actions:_actions,...profile}:Awaited<ReturnType<Users['profile']>>)=>profile)
  profile(@Req() req: ActorRequest) {
    return this.users.profile(req.actor);
  }
  @Patch() @ApiResponse(ownProfileSchema) update(@Req() req: ActorRequest, @ApiBody(profilePatchSchema) body: unknown) {
    return this.users.patchProfile(req.actor, body);
  }
  @SessionOnly()
  @Post('password') @HttpCode(204) password(
    @Req() req: ActorRequest,
    @ApiBody(passwordChangeSchema) body: unknown,
  ) {
    return this.users.changePassword(req.actor, body);
  }
}

@Require('admin.users.manage')
@Controller('users')
class UsersController {
  constructor(
    @Inject(Users) private readonly users: Users,
    @Inject(ManagedAccounts) private readonly managed: ManagedAccounts,
    @Inject(AccountDirectoryPolicy) private readonly policy: AccountDirectoryPolicy,
    @Inject(UserExport) private readonly exportUsers: UserExport,
  ) {}
  @Get() @Require('permission-directory.users.admin') @ApiLimitRecovery() @ApiResponse(pageResultSchema(managedAccountSchema))
  list(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.users.list(req.actor, query);
  }
  @Get('policy') @ApiResponse(directoryPolicySchema)
  getPolicy() {
    return this.policy.get();
  }
  @Patch('policy') @ApiResponse(directoryPolicySchema)
  updatePolicy(@Req() req: ActorRequest, @ApiBody(directoryPolicyPatchSchema) body: unknown) {
    return this.policy.patch(req.actor, body);
  }
  @Get('export') @ApiMediaType('text/csv') @ApiAdditionalResponse(422) @ManualReadQuota()
  export(@Req() req: ActorRequest, @ApiQuery(userExportQuery) query: unknown) {
    return this.exportUsers.download(req, query);
  }
  @UnscopedParams('id') @Get(':id') @ApiResponse(managedAccountSchema)
  get(@ApiParam('id', idSchema) id: string) {
    return this.managed.get(id);
  }
  @UnscopedParams('id')
  @Patch(':id') @Require('permission-directory.users.admin') @ApiResponse(managedAccountSchema)
  update(@Req() req: ActorRequest, @ApiParam('id', idSchema) id: string, @ApiBody(userPatchSchema) body: unknown) {
    return this.users.update(id, body, req.actor);
  }

  @UnscopedParams('id') @Patch(':id/profile') @ApiResponse(managedAccountSchema)
  editProfile(@Req() req: ActorRequest, @ApiParam('id', idSchema) id: string, @ApiBody(managedProfilePatchSchema) body: unknown) {
    return this.managed.profile(req.actor, id, body);
  }

  @UnscopedParams('id') @Post(':id/deletion') @ApiResponse(accountDeletionSchema)
  scheduleDeletion(@Req() req: ActorRequest, @ApiParam('id', idSchema) id: string) {
    return this.managed.scheduleDeletion(req.actor, id);
  }

  @UnscopedParams('id') @Delete(':id/deletion') @HttpCode(204)
  cancelDeletion(@Req() req: ActorRequest, @ApiParam('id', idSchema) id: string) {
    return this.managed.cancelDeletion(req.actor, id);
  }
}

@Module({
  imports: [SessionsModule],
  controllers: [ProfileController, UsersController, ProjectPeople, PersonalDataReports],
  providers: [Users, ManagedAccounts, ManagedAccountRetention, AccountDirectoryPolicy, UserExport],
  exports: [Users],
})
export class UsersModule {}
export { UsersModule as featureModule };
