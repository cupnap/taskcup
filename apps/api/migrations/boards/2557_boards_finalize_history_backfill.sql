INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for) VALUES
  ('schema.board_sprint_history.project_required','board_sprint_history','board_sprint_history_project_backfill_nn','project_id','boards.sprint_history_project');
