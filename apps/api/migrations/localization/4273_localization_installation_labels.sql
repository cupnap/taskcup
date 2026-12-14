CREATE FUNCTION localization_provisioned_name(constant_kind text, legacy_name text) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT coalesce((
    SELECT canonical_name FROM localization_stock_constants WHERE kind=constant_kind AND key='default'
  ),legacy_name)
$$;

CREATE OR REPLACE FUNCTION workflow_init(project uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO workflow_schemes(project_id,live)
  SELECT project,jsonb_build_object('statuses',
    jsonb_agg(jsonb_build_object('id',id,'name',name,'category',category,'translations',translations,
      'color',CASE category WHEN 'todo' THEN '#64748b' WHEN 'done' THEN '#14835e' ELSE '#2563eb' END) ORDER BY position),
    'workflows',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),
      'name',localization_provisioned_name('workflow','Основной процесс'),
      'typeIds','[]'::jsonb,'initialStatusId',(array_agg(id ORDER BY is_default DESC,position))[1],
      'statusIds',jsonb_agg(id ORDER BY position),'transitions',
      jsonb_agg(jsonb_build_object('from',null,'to',id,'name',name) ORDER BY position))))
  FROM issue_statuses WHERE project_id=project;
$$;

CREATE OR REPLACE FUNCTION init_project_board(project uuid, board_kind text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE board_id uuid;
BEGIN
  INSERT INTO boards(project_id,name,kind,stock_name)
  VALUES (project,localization_provisioned_name('board','Основная доска'),board_kind,true) RETURNING id INTO board_id;
  PERFORM board_initialize_status_columns(board_id,ARRAY[project],board_kind);
END $$;

CREATE OR REPLACE FUNCTION policy_create_visitor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.anonymous AND NOT OLD.anonymous THEN
    INSERT INTO users(email,name,active,anonymous_author)
      VALUES ('visitor:'||gen_random_uuid()::text,localization_provisioned_name('visitor','Анонимный посетитель'),false,true)
      ON CONFLICT (anonymous_author) WHERE anonymous_author DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
