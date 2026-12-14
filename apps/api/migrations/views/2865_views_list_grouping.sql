CREATE TABLE views_list_grouping (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  group_by text
);
