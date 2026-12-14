import type { Actor } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, ApiError } from '../../core';
import { requireLiveMutationToken } from '../../core/token-admission';
import { accountSessionProof } from '../sessions';

export async function requireOperationalWrite(access: AccessService, client: PoolClient, actor: Actor, confirmedSession = false) {
  if (confirmedSession && actor.token) throw new ApiError(403,'FORBIDDEN','Session required');
  if (actor.token) await requireLiveMutationToken(client,actor);
  else if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
  if (!await access.can(actor,'observability.manage',{},client,'write'))
    throw new ApiError(403,'FORBIDDEN','Permission denied');
  if (!actor.token) await access.requireAdminVerification(actor,{client,always:confirmedSession,activity:false});
}
