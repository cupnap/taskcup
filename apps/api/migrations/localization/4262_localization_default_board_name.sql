ALTER TABLE boards ADD COLUMN stock_name boolean NOT NULL DEFAULT false;
UPDATE boards b SET stock_name=true
WHERE b.name='Основная доска' AND b.kind='scrum' AND b.filter_id IS NULL
  AND EXISTS (SELECT FROM board_columns c WHERE c.board_id=b.id AND c.stock_status_category IS NOT NULL);

CREATE OR REPLACE FUNCTION init_project_board(project uuid) RETURNS void LANGUAGE sql AS $$
  WITH board AS (
    INSERT INTO boards(project_id,name,kind,stock_name) VALUES (project,'Основная доска','scrum',true) RETURNING id
  ), columns AS (
    INSERT INTO board_columns(board_id,name,position,stock_status_category)
    SELECT b.id,l.canonical_name,v.position,v.category
    FROM board b CROSS JOIN (VALUES ('todo',0),('in_progress',1),('done',2)) v(category,position)
    JOIN localization_stock_constants l ON l.kind='status' AND l.key=v.category
    WHERE EXISTS (SELECT FROM issue_statuses s WHERE s.project_id=project AND s.category=v.category)
    RETURNING id,board_id,stock_status_category
  )
  INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
  SELECT project,c.board_id,c.id,s.id FROM columns c
  JOIN issue_statuses s ON s.project_id=project AND s.category=c.stock_status_category;
$$;
