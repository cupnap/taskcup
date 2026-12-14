-- A removed reaction can be added again while its first event is still queued.
-- Match the notification to the transaction that created the surviving row.
ALTER TABLE issue_comment_reactions
  ADD COLUMN writer_xid xid8 NOT NULL DEFAULT pg_current_xact_id();
