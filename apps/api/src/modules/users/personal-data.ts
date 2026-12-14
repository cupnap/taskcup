import {Controller, HttpCode, Inject, Post, Req, Res} from '@nestjs/common';
import {personalDataReportResultSchema, personalDataReportSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {ApiError, Database, parse, ReadOnly, Require, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiResponse} from '../../core/api-schema';
import {registeredPerson} from '../../core/selectable-people';

@Controller('users/personal-data')
export class PersonalDataReports {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Require('identity.personal-data.report')
  @Post('report') @HttpCode(200) @ReadOnly()
  @ApiResponse(personalDataReportResultSchema) @ApiAdditionalResponse(204)
  async report(@Req() req: ActorRequest, @ApiBody(personalDataReportSchema) body: unknown, @Res({passthrough: true}) res: Response) {
    if (!req.actor.token?.serviceAccount || req.actor.sessionId)
      throw new ApiError(403, 'FORBIDDEN', 'An installation credential is required');
    const {accounts} = parse(personalDataReportSchema, body);
    const {rows} = await this.db.pool.query<{accountId: string; status: 'closed' | 'updated'}>(
      `SELECT a.account_id::text AS "accountId",CASE WHEN u.id IS NULL THEN 'closed' ELSE 'updated' END AS status
        FROM unnest($1::uuid[],$2::timestamptz[]) WITH ORDINALITY a(account_id,retrieved_at,position)
        LEFT JOIN users u ON u.id=a.account_id AND ${registeredPerson('u')} AND NOT u.service_account
        WHERE u.id IS NULL OR greatest(u.personal_data_updated_at,
          (SELECT visibility_changed_at FROM directory_policy)) > a.retrieved_at ORDER BY a.position`,
      [accounts.map(account => account.accountId), accounts.map(account => account.retrievedAt)],
    );
    if (!rows.length) {
      res.status(204);
      return;
    }
    return {accounts: rows};
  }
}
