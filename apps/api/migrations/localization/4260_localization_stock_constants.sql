-- Default localized labels for workflow statuses, issue types, priorities, and resolutions.
CREATE TABLE localization_stock_constants (
  kind text NOT NULL,
  key text NOT NULL,
  canonical_name text NOT NULL,
  translations jsonb NOT NULL,
  PRIMARY KEY (kind,key)
);

-- Array positions follow the stable status, type, priority and resolution keys below.
WITH localized(locale,statuses,types,priorities,resolutions) AS (VALUES
  ('ru',
    ARRAY['К выполнению', 'В работе', 'Готово'],
    ARRAY['Эпик', 'История', 'Задача', 'Баг', 'Подзадача'],
    ARRAY['Наивысший', 'Высокий', 'Средний', 'Низкий', 'Наинизший'],
    ARRAY['Готово', 'Не будет сделано', 'Дубликат', 'Не воспроизводится']),
  ('en',
    ARRAY['To Do', 'In Progress', 'Done'],
    ARRAY['Epic', 'Story', 'Task', 'Bug', 'Sub-task'],
    ARRAY['Highest', 'High', 'Medium', 'Low', 'Lowest'],
    ARRAY['Done', 'Won''t Do', 'Duplicate', 'Cannot Reproduce']),
  ('es',
    ARRAY['Por hacer', 'En curso', 'Hecho'],
    ARRAY['Epic', 'Historia', 'Tarea', 'Error', 'Subtarea'],
    ARRAY['Máxima', 'Alta', 'Media', 'Baja', 'Mínima'],
    ARRAY['Hecho', 'No se hará', 'Duplicado', 'No se puede reproducir']),
  ('de',
    ARRAY['Zu erledigen', 'In Bearbeitung', 'Erledigt'],
    ARRAY['Epic', 'Story', 'Aufgabe', 'Fehler', 'Unteraufgabe'],
    ARRAY['Höchste', 'Hoch', 'Mittel', 'Niedrig', 'Niedrigste'],
    ARRAY['Erledigt', 'Wird nicht erledigt', 'Duplikat', 'Nicht reproduzierbar']),
  ('ja',
    ARRAY['未着手', '進行中', '完了'],
    ARRAY['エピック', 'ストーリー', 'タスク', 'バグ', 'サブタスク'],
    ARRAY['最高', '高', '中', '低', '最低'],
    ARRAY['完了', '対応しない', '重複', '再現不可']),
  ('fr',
    ARRAY['À faire', 'En cours', 'Terminé'],
    ARRAY['Epic', 'Story', 'Tâche', 'Bug', 'Sous-tâche'],
    ARRAY['Maximale', 'Élevée', 'Moyenne', 'Faible', 'Minimale'],
    ARRAY['Terminé', 'Ne sera pas réalisé', 'Doublon', 'Impossible à reproduire']),
  ('pt-BR',
    ARRAY['A fazer', 'Em andamento', 'Concluído'],
    ARRAY['Épico', 'História', 'Tarefa', 'Bug', 'Subtarefa'],
    ARRAY['Mais alta', 'Alta', 'Média', 'Baixa', 'Mais baixa'],
    ARRAY['Concluído', 'Não será feito', 'Duplicado', 'Não é possível reproduzir']),
  ('it',
    ARRAY['Da fare', 'In corso', 'Completato'],
    ARRAY['Epic', 'Storia', 'Attività', 'Bug', 'Sottoattività'],
    ARRAY['Massima', 'Alta', 'Media', 'Bassa', 'Minima'],
    ARRAY['Completato', 'Non verrà fatto', 'Duplicato', 'Impossibile da riprodurre']),
  ('nl',
    ARRAY['Te doen', 'In uitvoering', 'Gereed'],
    ARRAY['Epic', 'Verhaal', 'Taak', 'Bug', 'Subtaak'],
    ARRAY['Hoogste', 'Hoog', 'Gemiddeld', 'Laag', 'Laagste'],
    ARRAY['Gereed', 'Wordt niet uitgevoerd', 'Duplicaat', 'Niet reproduceerbaar']),
  ('pl',
    ARRAY['Do zrobienia', 'W toku', 'Gotowe'],
    ARRAY['Epik', 'Historyjka', 'Zadanie', 'Błąd', 'Podzadanie'],
    ARRAY['Najwyższy', 'Wysoki', 'Średni', 'Niski', 'Najniższy'],
    ARRAY['Gotowe', 'Nie zostanie wykonane', 'Duplikat', 'Nie można odtworzyć']),
  ('tr',
    ARRAY['Yapılacak', 'Devam ediyor', 'Tamamlandı'],
    ARRAY['Epik', 'Hikâye', 'Görev', 'Hata', 'Alt görev'],
    ARRAY['En yüksek', 'Yüksek', 'Orta', 'Düşük', 'En düşük'],
    ARRAY['Tamamlandı', 'Yapılmayacak', 'Yinelenen', 'Yeniden oluşturulamıyor']),
  ('id',
    ARRAY['Perlu Dikerjakan', 'Sedang Dikerjakan', 'Selesai'],
    ARRAY['Epic', 'Story', 'Tugas', 'Bug', 'Subtugas'],
    ARRAY['Tertinggi', 'Tinggi', 'Sedang', 'Rendah', 'Terendah'],
    ARRAY['Selesai', 'Tidak Akan Dikerjakan', 'Duplikat', 'Tidak Dapat Direproduksi']),
  ('zh-CN',
    ARRAY['待办', '进行中', '已完成'],
    ARRAY['史诗', '故事', '任务', '缺陷', '子任务'],
    ARRAY['最高', '高', '中', '低', '最低'],
    ARRAY['已完成', '不予处理', '重复', '无法复现']),
  ('fa',
    ARRAY['آمادهٔ انجام', 'در حال انجام', 'انجام‌شده'],
    ARRAY['اپیک', 'استوری', 'کار', 'باگ', 'زیرکار'],
    ARRAY['بالاترین', 'بالا', 'متوسط', 'پایین', 'پایین‌ترین'],
    ARRAY['انجام‌شده', 'انجام نخواهد شد', 'تکراری', 'بازتولیدپذیر نیست']),
  ('cs',
    ARRAY['K provedení', 'Probíhá', 'Hotovo'],
    ARRAY['Epik', 'Příběh', 'Úkol', 'Chyba', 'Podúkol'],
    ARRAY['Nejvyšší', 'Vysoká', 'Střední', 'Nízká', 'Nejnižší'],
    ARRAY['Hotovo', 'Nebude provedeno', 'Duplikát', 'Nelze reprodukovat'])
),
labels AS (
  SELECT localized.locale, kind, key, name
  FROM localized
  CROSS JOIN LATERAL (
    SELECT 'status', key, name FROM unnest(ARRAY['todo','in_progress','done'], statuses) AS s(key,name)
    UNION ALL
    SELECT 'type', key, name FROM unnest(ARRAY['epic','story','task','bug','subtask'], types) AS t(key,name)
    UNION ALL
    SELECT 'priority', key, name FROM unnest(ARRAY['highest','high','medium','low','lowest'], priorities) AS p(key,name)
    UNION ALL
    SELECT 'resolution', key, name FROM unnest(ARRAY['done','wont_do','duplicate','cannot_reproduce'], resolutions) AS r(key,name)
  ) AS labels_for_locale(kind,key,name)
)
INSERT INTO localization_stock_constants(kind,key,canonical_name,translations)
SELECT kind,key,max(name) FILTER (WHERE locale='ru'),
  jsonb_object_agg(locale,jsonb_build_object('name',name)) FILTER (WHERE locale<>'ru')
FROM labels GROUP BY kind,key;

-- Existing translated names and descriptions take precedence independently.
CREATE FUNCTION localization_fill_stock_translations(stock jsonb, custom jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_object_agg(
    coalesce(seed.key,edited.key),coalesce(seed.value,'{}'::jsonb) || coalesce(edited.value,'{}'::jsonb)
  ),'{}'::jsonb)
  FROM jsonb_each(stock) seed FULL JOIN jsonb_each(custom) edited USING (key)
$$;

UPDATE issue_type_catalogue t
SET translations=localization_fill_stock_translations(l.translations,t.translations)
FROM localization_stock_constants l
WHERE l.kind='type' AND t.name=l.canonical_name
  AND t.level=CASE l.key WHEN 'epic' THEN 'epic' WHEN 'subtask' THEN 'subtask' ELSE 'standard' END;

UPDATE issue_priorities p
SET translations=localization_fill_stock_translations(l.translations,p.translations)
FROM localization_stock_constants l WHERE l.kind='priority' AND p.name=l.canonical_name;

UPDATE issue_resolutions r
SET translations=localization_fill_stock_translations(l.translations,r.translations)
FROM localization_stock_constants l WHERE l.kind='resolution' AND r.legacy_key=l.key AND r.name=l.canonical_name;

UPDATE issue_statuses s
SET translations=localization_fill_stock_translations(l.translations,s.translations)
FROM localization_stock_constants l WHERE l.kind='status' AND s.category=l.key AND s.name=l.canonical_name;

UPDATE workflow_retired_statuses s
SET translations=localization_fill_stock_translations(l.translations,s.translations)
FROM localization_stock_constants l WHERE l.kind='status' AND s.name=l.canonical_name;

-- Keep editable workflow definitions in sync with their projected statuses,
-- preserving drafts' independent translations and canonical labels.
CREATE FUNCTION localization_fill_workflow_statuses(project uuid, definition jsonb) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT jsonb_set(definition, '{statuses}', patched.statuses)
  FROM (
    SELECT coalesce(jsonb_agg(CASE WHEN l.key IS NULL THEN entry.status ELSE
      jsonb_set(entry.status,'{translations}',localization_fill_stock_translations(
        l.translations || coalesce(s.translations,'{}'::jsonb),coalesce(entry.status->'translations','{}'::jsonb)
      )) END ORDER BY entry.position),'[]'::jsonb) AS statuses
    FROM jsonb_array_elements(definition->'statuses') WITH ORDINALITY AS entry(status,position)
    LEFT JOIN localization_stock_constants l ON l.kind='status' AND l.key=entry.status->>'category'
      AND l.canonical_name=entry.status->>'name'
    LEFT JOIN issue_statuses s ON s.id=(entry.status->>'id')::uuid AND s.project_id=project
      AND s.name=l.canonical_name AND s.category=l.key
  ) patched
$$;

WITH definitions AS (
  SELECT project_id,localization_fill_workflow_statuses(project_id,live) AS live,
    localization_fill_workflow_statuses(project_id,draft) AS draft FROM workflow_schemes
)
UPDATE workflow_schemes w SET live=d.live,draft=d.draft FROM definitions d
WHERE w.project_id=d.project_id AND (w.live,w.draft) IS DISTINCT FROM (d.live,d.draft);
DROP FUNCTION localization_fill_workflow_statuses(uuid,jsonb);

CREATE OR REPLACE FUNCTION init_project_issues(project uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock_shared(8351961);
  INSERT INTO issue_config_projects(project_id,type_scheme_id,priority_scheme_id)
  SELECT project,t.id,r.id FROM issue_config_schemes t CROSS JOIN issue_config_schemes r
  WHERE t.kind='type-schemes' AND t.system_default AND r.kind='priority-schemes' AND r.system_default;
  SELECT issue_config_apply_types(project);
  INSERT INTO issue_statuses(project_id,name,category,position,is_default,translations)
  SELECT project,l.canonical_name,v.category,v.position,v.category='todo',l.translations
  FROM (VALUES ('todo',1),('in_progress',2),('done',3)) v(category,position)
  JOIN localization_stock_constants l ON l.kind='status' AND l.key=v.category;
  INSERT INTO issue_counters(project_id) VALUES (project);
$$;

CREATE OR REPLACE FUNCTION workflow_init(project uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO workflow_schemes(project_id,live)
  SELECT project,jsonb_build_object('statuses',
    jsonb_agg(jsonb_build_object('id',id,'name',name,'category',category,'translations',translations,
      'color',CASE category WHEN 'todo' THEN '#64748b' WHEN 'done' THEN '#14835e' ELSE '#2563eb' END) ORDER BY position),
    'workflows',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'name','Основной процесс',
      'typeIds','[]'::jsonb,'initialStatusId',(array_agg(id ORDER BY is_default DESC,position))[1],
      'statusIds',jsonb_agg(id ORDER BY position),'transitions',
      jsonb_agg(jsonb_build_object('from',null,'to',id,'name',name) ORDER BY position))))
  FROM issue_statuses WHERE project_id=project;
$$;

ALTER TABLE board_columns ADD COLUMN stock_status_category text
  CHECK (stock_status_category IN ('todo','in_progress','done'));

-- A legacy column is a default only if its name and all mapped statuses
-- still match the original category mapping.
UPDATE board_columns c SET stock_status_category=l.key
FROM localization_stock_constants l
WHERE l.kind='status' AND c.name=l.canonical_name
  AND EXISTS (SELECT FROM board_column_statuses m WHERE m.board_id=c.board_id AND m.column_id=c.id)
  AND NOT EXISTS (
    SELECT FROM board_column_statuses m JOIN issue_statuses s ON s.id=m.status_id
    WHERE m.board_id=c.board_id AND m.column_id=c.id AND s.category<>l.key
  );

CREATE OR REPLACE FUNCTION init_project_board(project uuid) RETURNS void LANGUAGE sql AS $$
  WITH board AS (
    INSERT INTO boards(project_id,name,kind) VALUES (project,'Основная доска','scrum') RETURNING id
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
