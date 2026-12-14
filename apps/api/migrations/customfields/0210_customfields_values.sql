CREATE TABLE customfield_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_project_id uuid REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','textarea','number','date','datetime','select','multiselect','user','users','labels','url')),
  project_ids uuid[] NOT NULL DEFAULT '{}',
  type_ids uuid[] NOT NULL DEFAULT '{}',
  required boolean NOT NULL DEFAULT false,
  options text[] NOT NULL DEFAULT '{}',
  default_value jsonb
);
CREATE INDEX customfield_owner ON customfield_definitions(owner_project_id);
CREATE TABLE customfield_values (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  field_id uuid NOT NULL REFERENCES customfield_definitions ON DELETE CASCADE,
  value jsonb NOT NULL,
  text_value text,
  number_value double precision,
  date_value date,
  time_value timestamptz,
  user_value uuid REFERENCES users,
  list_value text[],
  PRIMARY KEY(issue_id,field_id)
);
CREATE INDEX customfield_text ON customfield_values(field_id,left(text_value,256),issue_id) WHERE text_value IS NOT NULL;
CREATE INDEX customfield_number ON customfield_values(field_id,number_value,issue_id) WHERE number_value IS NOT NULL;
CREATE INDEX customfield_date ON customfield_values(field_id,date_value,issue_id) WHERE date_value IS NOT NULL;
CREATE INDEX customfield_time ON customfield_values(field_id,time_value,issue_id) WHERE time_value IS NOT NULL;
CREATE INDEX customfield_user ON customfield_values(field_id,user_value,issue_id) WHERE user_value IS NOT NULL;
CREATE INDEX customfield_list ON customfield_values USING gin(list_value) WHERE list_value IS NOT NULL;
