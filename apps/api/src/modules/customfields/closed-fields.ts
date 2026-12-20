import {Controller, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {idSchema, type Actor, type CustomFieldDefinition} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import type {IssueConnection} from '../issues';
import {invalidateQueryFields} from '../query';
import {CustomFieldDefinitions} from './definitions';
import {forgetUnanswerable} from './withdrawals';

const empty = z.object({}).strict();
const fieldSchema = z.object({id: idSchema}).strict();

const connections = `SELECT pass.site_id FROM peer_project_environment_refs r JOIN peer_sites s ON s.id=r.site_id
  JOIN peer_project_passes pass ON pass.site_id=r.site_id
  WHERE r.kind='field' AND r.local_id=w.field_id AND s.project_id=w.project_id AND pass.state<>'disconnected'`;

// The catalogue of a project tells its administrator which fields the source hides, whether anything still decides that, and
// where rules that came with a copy wait for a word about their field.
export async function markClosedFields(client: IssueConnection, projectId: string, fields: CustomFieldDefinition[]) {
  const {rows} = await client.query<{id: string; canShow: boolean}>(`SELECT w.field_id AS id,NOT EXISTS (${connections}) AS "canShow"
    FROM customfield_withdrawals w WHERE w.project_id=$1 AND w.hidden AND w.field_id=ANY($2::uuid[])`, [projectId, fields.map(({id}) => id)]);
  const closed = new Map(rows.map(({id, canShow}) => [id, {canShow}]));
  const {rows: waiting} = await client.query<{id: string}>('SELECT field_id AS id FROM customfield_unconfirmed_rules WHERE project_id=$1', [projectId]);
  const unconfirmed = new Set(waiting.map(({id}) => id));
  return fields.map(field => ({...field, ...closed.has(field.id) && {sourceClosed: closed.get(field.id)},
    ...unconfirmed.has(field.id) && {rulesUnconfirmed: true as const}}));
}

@Injectable()
export class ClosedFields {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
  ) {}

  private async settle(actor: Actor, projectId: string, fieldId: string, decide: (client: Transaction['client']) => Promise<void>) {
    await this.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      await this.definitions.check(actor, projectId, tx.client);
      await decide(tx.client);
      tx.publish({type: 'query.fields.changed', payload: {}});
      tx.publish({type: 'customfields.definition.changed', payload: {fieldId, projectId, actorId: actor.id, operation: 'updated'}});
    });
    invalidateQueryFields();
    return {id: fieldId};
  }

  show(actor: Actor, projectId: string, fieldId: string) {
    return this.settle(actor, projectId, fieldId, async client => {
      const {rowCount: closed} = await client.query(`SELECT FROM customfield_withdrawals w JOIN customfield_definitions d ON d.id=w.field_id
        WHERE w.project_id=$1 AND w.field_id=$2 AND w.hidden FOR UPDATE OF w`, [projectId, fieldId]);
      if (!closed) throw new ApiError(404, 'NOT_FOUND', 'Custom field not found');
      const {rowCount: managed} = await client.query(
        `SELECT FROM customfield_withdrawals w WHERE w.project_id=$1 AND w.field_id=$2 AND EXISTS (${connections})`, [projectId, fieldId]);
      if (managed) throw new ApiError(409, 'CUSTOMFIELD_SOURCE_CLOSED', 'A connection to the source still manages this field');
      await client.query('DELETE FROM customfield_withdrawals WHERE project_id=$1 AND field_id=$2', [projectId, fieldId]);
      await forgetUnanswerable(client, projectId, [fieldId]);
    });
  }

  confirmRules(actor: Actor, projectId: string, fieldId: string) {
    return this.settle(actor, projectId, fieldId, async client => {
      const {rowCount: confirmed} = await client.query(`DELETE FROM customfield_unconfirmed_rules r WHERE r.project_id=$1 AND r.field_id=$2
        AND NOT EXISTS (SELECT FROM customfield_withdrawals w WHERE w.project_id=r.project_id AND w.field_id=r.field_id AND w.hidden)`, [projectId, fieldId]);
      if (!confirmed) throw new ApiError(404, 'NOT_FOUND', 'Custom field not found');
    });
  }
}

@Controller('projects/:projectId/custom-fields')
@Require('customfields.manage', 'projectId')
export class ProjectClosedFields {
  constructor(@Inject(ClosedFields) private readonly closed: ClosedFields) {}

  @Post(':closedFieldId/show-again')
  @UnscopedParams('closedFieldId')
  @HttpCode(200)
  @ApiResponse(fieldSchema)
  show(@Req() request: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiParam('closedFieldId', idSchema) fieldId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.closed.show(request.actor, parse(idSchema, projectId), parse(idSchema, fieldId));
  }

  @Post(':closedFieldId/confirm-rules')
  @UnscopedParams('closedFieldId')
  @HttpCode(200)
  @ApiResponse(fieldSchema)
  confirmRules(@Req() request: ActorRequest, @ApiParam('projectId', idSchema) projectId: string,
    @ApiParam('closedFieldId', idSchema) fieldId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.closed.confirmRules(request.actor, parse(idSchema, projectId), parse(idSchema, fieldId));
  }
}
