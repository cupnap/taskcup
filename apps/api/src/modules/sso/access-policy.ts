import type {PoolClient} from 'pg';
import {ApiError} from '../../core/errors';

export async function inviteDomain(client:PoolClient,email:string) {
  const {rows:[policy]} = await client.query('SELECT restrict_invites FROM sso_policy FOR SHARE');
  if (!policy?.restrict_invites) return;
  if (!(await client.query('SELECT id FROM sso_domains WHERE name=$1 AND approved FOR SHARE',
    [email.split('@').at(-1)])).rowCount) throw new ApiError(403,'SSO_INVITE_DOMAIN','Invitations are restricted to approved domains');
}

export async function signupAllowed(client:Pick<PoolClient,'query'>,email:string) {
  const {rows:[policy]} = await client.query('SELECT signup FROM sso_policy FOR SHARE');
  const domain = (await client.query('SELECT approved,provider_id FROM sso_domains WHERE name=$1 FOR SHARE',
    [email.split('@').at(-1)])).rows[0];
  if (domain?.provider_id || policy?.signup === 'closed' || (policy?.signup === 'approved' && !domain?.approved))
    throw new ApiError(403,'SSO_SIGNUP_CLOSED','Registration is unavailable for this domain');
}
