CREATE TABLE vcs_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  repository_id uuid NOT NULL REFERENCES vcs_repositories ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('branch','commit','request')),
  external_id text NOT NULL,
  title text NOT NULL,
  url text NOT NULL,
  author text,
  happened_at timestamptz,
  source_updated_at timestamptz,
  observed_at timestamptz NOT NULL,
  status text CHECK (status IN ('open','draft','merged','closed','declined')),
  reviewers jsonb NOT NULL DEFAULT '[]',
  issue_keys text[] NOT NULL DEFAULT '{}',
  deleted boolean NOT NULL DEFAULT false,
  UNIQUE(repository_id,kind,external_id),
  UNIQUE(id,kind)
);

CREATE TABLE vcs_issue_links (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  item_id uuid NOT NULL,
  kind text NOT NULL,
  matched_project_id uuid NOT NULL,
  PRIMARY KEY(issue_id,item_id),
  FOREIGN KEY(item_id,kind) REFERENCES vcs_items(id,kind) ON DELETE CASCADE
);
CREATE INDEX vcs_issue_links_by_item ON vcs_issue_links(item_id,issue_id);
CREATE INDEX vcs_issue_links_by_kind ON vcs_issue_links(kind,issue_id,item_id);
CREATE INDEX vcs_items_open ON vcs_items(id) WHERE kind='request' AND status IN ('open','draft');
CREATE INDEX vcs_items_branch_snapshot ON vcs_items(repository_id,observed_at,id)
  WHERE kind='branch' AND NOT deleted;
