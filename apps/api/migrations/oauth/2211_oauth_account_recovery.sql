-- Called under the user row lock by administrative recovery and deactivation.
CREATE FUNCTION oauth_withdraw_account(target uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE oauth_grants SET revoked_at=statement_timestamp() WHERE user_id=target AND revoked_at IS NULL;
  UPDATE oauth_peer_links SET invalidated=true WHERE user_id=target AND NOT invalidated;
END $$;

CREATE OR REPLACE FUNCTION oauth_withdraw_disabled_account() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM oauth_withdraw_account(NEW.id);
  RETURN NEW;
END $$;
DROP TRIGGER oauth_peer_disable ON users;
DROP FUNCTION oauth_peer_disable_user();
