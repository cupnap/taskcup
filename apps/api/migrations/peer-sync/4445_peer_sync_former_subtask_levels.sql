-- Older conversions kept the transfer level copied at creation or reparenting.
-- The first type change after the assignment tells us the type at assignment.
-- Entering a subtask can write the level before writing the type in the same
-- transaction. A copy that received the level as a task must stay restricted.
INSERT INTO peer_project_subtask_repairs(issue_id)
  SELECT i.id FROM peer_project_passes p JOIN issues i ON i.security_level_id=p.restricted_level_id
  JOIN issue_types current_type ON current_type.id=i.type_id AND NOT current_type.subtask
  JOIN LATERAL (
    SELECT h.new_value,h.created_at,h.writer_xid FROM issue_history h WHERE h.issue_id=i.id AND h.field='securityLevelId'
    ORDER BY h.created_at DESC,h.id DESC LIMIT 1
  ) assigned ON assigned.new_value=to_jsonb(p.restricted_level_id)
  JOIN LATERAL (
    SELECT CASE WHEN h.writer_xid=assigned.writer_xid THEN h.new_value ELSE h.old_value END AS type_id
    FROM issue_history h WHERE h.issue_id=i.id AND h.field='typeId' AND h.created_at>=assigned.created_at
    ORDER BY h.created_at,h.id LIMIT 1
  ) placement ON true
  JOIN issue_types inherited_type ON to_jsonb(inherited_type.id)=placement.type_id AND inherited_type.subtask
  WHERE NOT EXISTS(SELECT FROM peer_project_held_levels h WHERE h.issue_id=i.id)
  ON CONFLICT DO NOTHING;
