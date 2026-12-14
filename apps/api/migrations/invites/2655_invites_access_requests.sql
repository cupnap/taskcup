ALTER TABLE mail_delivery DROP CONSTRAINT mail_security_delivery_shape,
  ADD CONSTRAINT mail_security_delivery_shape CHECK (
    (security_kind IS NULL AND security_address_hash IS NULL AND security_address_verified_at IS NULL) OR
    (security_kind IS NOT NULL AND security_address_hash IS NOT NULL
      AND ((security_kind='invitation')=(security_address_verified_at IS NULL))
      AND test_to IS NULL AND NOT verify_address AND issue_id IS NULL AND NOT digest)
  ) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.mail_delivery.security_shape','mail_delivery','mail_security_delivery_shape');

ALTER TABLE account_links DROP CONSTRAINT account_links_purpose_check,
  ADD CONSTRAINT account_links_purpose_check CHECK (
    purpose='invite' OR (purpose='reset' AND mail_delivery_id IS NULL) OR
    (purpose='self-reset' AND mail_delivery_id IS NOT NULL)
  );

CREATE TABLE invitation_groups (
  token_hash text NOT NULL REFERENCES account_links(token_hash) ON UPDATE CASCADE ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE,
  PRIMARY KEY(token_hash,group_id)
);
CREATE INDEX invitation_groups_by_group ON invitation_groups(group_id);

-- A verified federated identity may activate an account originally invited by email.
CREATE FUNCTION apply_pending_invitation_groups(account uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO permission_group_members(group_id,user_id)
  SELECT assignment.group_id,account
  FROM invitation_groups assignment JOIN account_links l USING(token_hash)
  JOIN users u ON u.id=l.user_id CROSS JOIN sso_policy policy
  LEFT JOIN mail_delivery d ON d.id=l.mail_delivery_id
  WHERE l.user_id=account AND l.purpose='invite' AND l.expires_at>clock_timestamp()
    AND (l.mail_delivery_id IS NULL OR d.security_address_hash=encode(sha256(convert_to(u.email,'UTF8')),'hex'))
    AND (NOT policy.restrict_invites OR EXISTS (
      SELECT 1 FROM sso_domains domain WHERE domain.approved AND domain.name=split_part(u.email,'@',2)))
  ON CONFLICT DO NOTHING
$$;

CREATE TABLE access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('site','invitation','project','issue','mention')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  requester_id uuid REFERENCES users ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE CASCADE,
  project_id uuid REFERENCES projects ON DELETE CASCADE,
  issue_id uuid REFERENCES issues ON DELETE CASCADE,
  name text,
  email text,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  decided_at timestamptz,
  decision_by uuid REFERENCES users ON DELETE SET NULL,
  CHECK (
    (kind IN ('site','invitation') AND name IS NOT NULL AND email IS NOT NULL
      AND project_id IS NULL AND issue_id IS NULL AND user_id IS NULL
      AND ((kind='invitation') = (requester_id IS NOT NULL))) OR
    (kind IN ('project','issue','mention') AND name IS NULL AND email IS NULL
      AND project_id IS NOT NULL AND user_id IS NOT NULL AND requester_id IS NOT NULL
      AND ((kind IN ('issue','mention')) = (issue_id IS NOT NULL)))
  ),
  CHECK ((status='pending')=(decided_at IS NULL))
);
CREATE UNIQUE INDEX access_requests_pending_email ON access_requests(email) WHERE status='pending' AND email IS NOT NULL;
CREATE UNIQUE INDEX access_requests_pending_resource ON access_requests(user_id,project_id,issue_id) NULLS NOT DISTINCT
  WHERE status='pending' AND user_id IS NOT NULL;
CREATE INDEX access_requests_review ON access_requests(project_id,status,created_at DESC,id DESC);
CREATE INDEX access_requests_personal ON access_requests(user_id);
CREATE INDEX access_requests_requester ON access_requests(requester_id);
CREATE INDEX access_requests_email ON access_requests(email) WHERE email IS NOT NULL;
CREATE INDEX access_requests_issue ON access_requests(issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX access_requests_expiry ON access_requests(created_at,id);

CREATE FUNCTION erase_identity_access_requests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM access_requests WHERE user_id=OLD.id OR requester_id=OLD.id OR email=OLD.email;
  RETURN NEW;
END $$;
CREATE TRIGGER erase_identity_access_requests BEFORE UPDATE OF deleted_at ON users
FOR EACH ROW WHEN(OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION erase_identity_access_requests();
