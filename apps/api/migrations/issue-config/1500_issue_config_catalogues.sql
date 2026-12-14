CREATE TABLE issue_type_catalogue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  icon text,
  position integer NOT NULL CHECK (position > 0),
  level text NOT NULL CHECK (level IN ('epic','standard','subtask')),
  version integer NOT NULL DEFAULT 1,
  retired_at timestamptz
);
CREATE UNIQUE INDEX issue_type_catalogue_name ON issue_type_catalogue(lower(name));

INSERT INTO issue_type_catalogue(name,position,level) VALUES
  ('Эпик',1,'epic'), ('История',2,'standard'), ('Задача',3,'standard'),
  ('Баг',4,'standard'), ('Подзадача',5,'subtask');
INSERT INTO issue_type_catalogue(name,position,level)
SELECT DISTINCT ON (lower(name)) name, greatest(position,1),
       CASE WHEN epic THEN 'epic' WHEN subtask THEN 'subtask' ELSE 'standard' END
FROM issue_types ORDER BY lower(name),project_id
ON CONFLICT DO NOTHING;

ALTER TABLE issue_types ADD COLUMN catalogue_id uuid REFERENCES issue_type_catalogue;
ALTER TABLE issue_types ADD COLUMN available boolean NOT NULL DEFAULT true;
ALTER TABLE issue_types ADD COLUMN icon text;
ALTER TABLE issue_types ADD COLUMN description text NOT NULL DEFAULT '';
UPDATE issue_types t SET catalogue_id=c.id FROM issue_type_catalogue c WHERE lower(t.name)=lower(c.name);
ALTER TABLE issue_types ALTER COLUMN catalogue_id SET NOT NULL;
ALTER TABLE issue_types ADD UNIQUE (project_id,catalogue_id);

ALTER TABLE issue_priorities DROP CONSTRAINT issue_priorities_position_key;
ALTER TABLE issue_priorities DROP CONSTRAINT issue_priorities_name_key;
CREATE UNIQUE INDEX issue_priorities_name ON issue_priorities(lower(name));
ALTER TABLE issue_priorities
  ADD COLUMN description text NOT NULL DEFAULT '',
  ADD COLUMN icon text,
  ADD COLUMN color text,
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD COLUMN retired_at timestamptz;
UPDATE issue_priorities SET color=CASE position
  WHEN 1 THEN '#b42318' WHEN 2 THEN '#c2410c' WHEN 3 THEN '#8a5900'
  WHEN 4 THEN '#2563eb' ELSE '#475569' END;

CREATE TABLE issue_resolutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legacy_key text UNIQUE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  position integer NOT NULL CHECK (position > 0),
  is_default boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  retired_at timestamptz
);
CREATE UNIQUE INDEX issue_resolutions_name ON issue_resolutions(lower(name));
CREATE UNIQUE INDEX issue_resolutions_default ON issue_resolutions(is_default) WHERE is_default;
INSERT INTO issue_resolutions(legacy_key,name,position,is_default) VALUES
  ('done','Готово',1,true), ('wont_do','Не будет сделано',2,false),
  ('duplicate','Дубликат',3,false), ('cannot_reproduce','Не воспроизводится',4,false);

ALTER TABLE issues DROP CONSTRAINT issues_workflow_resolution_check;
ALTER TABLE issues ADD COLUMN resolution_id uuid REFERENCES issue_resolutions;
UPDATE issues i SET resolution_id=r.id FROM issue_resolutions r WHERE r.legacy_key=i.workflow_resolution;
CREATE INDEX issues_by_resolution ON issues(resolution_id,id)
  WHERE resolution_id IS NOT NULL;

-- Preserve the legacy workflow value for clients and history, while the UUID
-- column owns the reference. Older installations can still write a known key.
CREATE FUNCTION issue_config_sync_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='UPDATE' AND NEW.resolution_id IS DISTINCT FROM OLD.resolution_id)
      OR (TG_OP='INSERT' AND NEW.resolution_id IS NOT NULL) THEN
    SELECT coalesce(legacy_key,id::text) INTO NEW.workflow_resolution FROM issue_resolutions WHERE id=NEW.resolution_id;
  ELSIF NEW.workflow_resolution IS NULL THEN
    NEW.resolution_id := NULL;
  ELSE
    SELECT id,coalesce(legacy_key,id::text) INTO STRICT NEW.resolution_id,NEW.workflow_resolution
    FROM issue_resolutions WHERE legacy_key=NEW.workflow_resolution OR id::text=NEW.workflow_resolution;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issue_config_resolution BEFORE INSERT OR UPDATE OF workflow_resolution,resolution_id ON issues
  FOR EACH ROW EXECUTE FUNCTION issue_config_sync_resolution();

CREATE TABLE issue_link_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  outward text NOT NULL,
  inward text NOT NULL,
  outward_key text NOT NULL UNIQUE,
  inward_key text NOT NULL UNIQUE,
  is_symmetric boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  retired_at timestamptz
);
CREATE UNIQUE INDEX issue_link_types_name ON issue_link_types(lower(name));
INSERT INTO issue_link_types(name,outward,inward,outward_key,inward_key,is_symmetric) VALUES
  ('Блокировка','Блокирует','Блокируется','blocks','blockedBy',false),
  ('Дублирование','Дублирует','Дублируется','duplicates','duplicatedBy',false),
  ('Связь','Связана с','Связана с','relates','relates',true),
  ('Клонирование','Клонирует','Клонирована задачей','clones','clonedBy',false);
ALTER TABLE issue_links DROP CONSTRAINT issue_links_kind_check;
ALTER TABLE issue_links ADD FOREIGN KEY (kind) REFERENCES issue_link_types(outward_key);
CREATE INDEX issue_links_kind_source ON issue_links(kind,source_id);
CREATE INDEX issue_links_kind_target ON issue_links(kind,target_id);
