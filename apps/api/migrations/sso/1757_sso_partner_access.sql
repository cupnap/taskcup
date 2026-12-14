-- Approval grants an email domain access to registration. Managing accounts and assigning an IdP also require proof of ownership.
ALTER TABLE sso_domains DROP CONSTRAINT sso_domains_check,
  ADD CONSTRAINT sso_domain_ownership_required CHECK (verified_at IS NOT NULL OR (provider_id IS NULL AND NOT claimed));
