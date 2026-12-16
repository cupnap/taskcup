-- Keep the encrypted object and its stable ID while removing it from the issue's
-- attachment collection. The existing attachment move trigger maintains counts.
ALTER TABLE issue_attachments
  ALTER COLUMN issue_id DROP NOT NULL,
  ADD COLUMN held_issue_id uuid,
  ADD CONSTRAINT issue_attachments_held_issue_fk FOREIGN KEY(held_issue_id) REFERENCES issues ON DELETE CASCADE NOT VALID,
  ADD CONSTRAINT issue_attachments_one_owner CHECK (num_nonnulls(issue_id,held_issue_id)=1) NOT VALID;

ALTER TABLE peer_sync_items ADD COLUMN public_comment_ids text[] NOT NULL DEFAULT '{}';

-- Older transfers already rendered source media into issue-scoped local IDs.
WITH referenced AS (
  SELECT c.binding_id,c.remote_id AS comment_id,ref #>> '{}' AS file_id
  FROM peer_sync_items c JOIN issue_comments body ON body.id=c.local_id
  CROSS JOIN LATERAL jsonb_path_query(body.body_doc,'strict $.** ? (@.type == "media" || @.type == "mediaInline").attrs.id','{}',true) ref
  WHERE c.kind='comment' AND c.origin='remote' AND body.body_doc IS NOT NULL
), owners AS (
  SELECT binding_id,file_id,array_agg(DISTINCT comment_id ORDER BY comment_id) AS ids FROM referenced GROUP BY binding_id,file_id
)
UPDATE peer_sync_items r SET public_comment_ids=o.ids FROM owners o
WHERE r.binding_id=o.binding_id AND r.kind='attachment' AND r.origin='remote' AND r.local_id::text=o.file_id;
