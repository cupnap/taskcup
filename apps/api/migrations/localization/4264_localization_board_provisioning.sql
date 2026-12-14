CREATE OR REPLACE FUNCTION board_initialize_status_columns(board uuid, projects uuid[], board_kind text)
RETURNS void LANGUAGE sql AS $$
  WITH statuses AS MATERIALIZED (
    SELECT s.id,s.project_id,s.position,
      CASE WHEN board_kind='business' THEN s.id::text ELSE s.category END AS group_key,
      CASE WHEN board_kind='business' THEN s.name ELSE stock.canonical_name END AS name,
      CASE WHEN board_kind<>'business' THEN stock.key END AS stock_status_category
    FROM issue_statuses s
    LEFT JOIN localization_stock_constants stock ON stock.kind='status' AND stock.key=s.category
    WHERE s.project_id=ANY(projects)
  ), grouped AS (
    SELECT group_key,min(position) AS position,min(name) AS name,min(stock_status_category) AS stock_status_category
    FROM statuses GROUP BY group_key
  ), ordered AS (
    SELECT group_key,name,stock_status_category,row_number() OVER (ORDER BY position,group_key)-1 AS position
    FROM grouped
  ), columns AS (
    INSERT INTO board_columns(board_id,position,name,stock_status_category)
    SELECT board,position,name,stock_status_category FROM ordered RETURNING id,position
  )
  INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
  SELECT s.project_id,board,c.id,s.id FROM columns c JOIN ordered o USING(position)
  JOIN statuses s USING(group_key);
$$;

CREATE OR REPLACE FUNCTION init_project_board(project uuid, board_kind text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE board_id uuid;
BEGIN
  INSERT INTO boards(project_id,name,kind,stock_name) VALUES (project,'Основная доска',board_kind,true) RETURNING id INTO board_id;
  PERFORM board_initialize_status_columns(board_id,ARRAY[project],board_kind);
END $$;

CREATE OR REPLACE FUNCTION init_project_board(project uuid) RETURNS void LANGUAGE sql AS $$
  SELECT init_project_board(project,'scrum');
$$;
