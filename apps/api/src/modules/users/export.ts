import {Inject, Injectable, StreamableFile} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {open, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import {type Actor} from '@taskcup/shared';
import {ApiError, Database, parse, type ActorRequest} from '../../core';
import {chargeRead} from '../../core/api-admission';
import {appendAudit} from '../../core/audit';
import {csvCell} from '../../core/csv';
import {regionalCsv} from '../../core/regional-csv';
import {registeredPerson} from '../../core/selectable-people';
import {positiveSetting} from '../../core/token-admission';
import {userExportLabels} from './export-labels';

export const userExportQuery = z.object({}).strict();
const headers = ['id', 'name', 'email', 'status', 'lastLoginAt', 'lastActiveAt', 'productAccess', 'systemAdministrator', 'serviceAccount', 'groups'] as const;
type ExportRow = Record<typeof headers[number], string | Date | boolean | null>;

@Injectable()
export class UserExport {
  constructor(@Inject(Database) private readonly db: Database) {}

  async download(req: ActorRequest, query: unknown) {
    parse(userExportQuery, query);
    const {file,count}=await chargeRead(req,()=>this.snapshot(req.actor),{rows:value=>value.count,dispose:value=>value.file.close()});
    try {
      if (req.method==='GET') await this.audit(req.actor,count);
      return new StreamableFile(file.createReadStream({start:0}), {
        type: 'text/csv; charset=utf-8', disposition: 'attachment; filename="users.csv"',
      });
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async snapshot(actor: Actor) {
    const maximum = positiveSetting('USER_EXPORT_MAX_ROWS', 50_000);
    const path = join(tmpdir(), 'taskcup-users-' + randomUUID());
    const file = await open(path, 'wx+', 0o600);
    try {
      await unlink(path);
      const count = await this.db.transaction(async ({client}) => {
        const {language, date} = await regionalCsv(client, actor);
        await file.writeFile('\uFEFF' + userExportLabels[language].map(csvCell).join(',') + '\r\n');
        await client.query(`DECLARE exported_users NO SCROLL CURSOR FOR
          SELECT u.id,u.name,u.email,u.status,u.last_login_at AS "lastLoginAt",
            directory_last_activity(u.id,u.last_login_at) AS "lastActiveAt",u.active AND directory_product_allowed(u) AS "productAccess",
            u.sysadmin AS "systemAdministrator",
            u.service_account AS "serviceAccount",string_agg(g.name,'; ' ORDER BY g.name) AS groups
          FROM users u LEFT JOIN permission_group_members m ON m.user_id=u.id
          LEFT JOIN permission_groups g ON g.id=m.group_id WHERE ${registeredPerson('u')}
          GROUP BY u.id ORDER BY u.name,u.id LIMIT $1`, [maximum + 1],
        );
        let count = 0;
        for (;;) {
          const {rows} = await client.query<ExportRow>('FETCH FORWARD 500 FROM exported_users');
          count += rows.length;
          if (count > maximum) throw new ApiError(422, 'USER_EXPORT_LIMIT', 'User export exceeds the row limit');
          await file.writeFile(rows.map(row => headers.map(key => {
            const value = row[key];
            return csvCell(value instanceof Date ? date(value) : String(value ?? ''));
          }).join(',') + '\r\n').join(''));
          if (rows.length < 500) break;
        }
        return count;
      });
      return {file,count};
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private audit(actor:Actor,count:number) {
    return this.db.transaction(async ({client,publish})=>{
      await appendAudit(client, null, {
      actorId:actor.id, via:actor.token?'token':'session', credentialId:actor.token?.id ?? null,
      projectId:null, objectId:null, ip:'', userAgent:'other', action:'admin.users.manage',
      details:{method:'GET',route:'/users/export'},
      });
      if (count) publish({type:'security-detect.activity',payload:{id:actor.id,kind:'massExport',count}});
    });
  }
}
