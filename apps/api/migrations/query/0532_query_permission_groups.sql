INSERT INTO permission_groups(id,name)
SELECT g.id,g.name FROM query_groups g
WHERE NOT EXISTS (SELECT 1 FROM permission_groups p WHERE p.name=g.name);
INSERT INTO permission_group_members(group_id,user_id)
SELECT p.id,m.user_id FROM query_group_members m
JOIN query_groups g ON g.id=m.group_id JOIN permission_groups p ON p.name=g.name
ON CONFLICT DO NOTHING;
ALTER TABLE query_saved_filters DROP CONSTRAINT query_saved_filters_group_id_fkey;
UPDATE query_saved_filters f SET group_id=p.id
FROM query_groups g JOIN permission_groups p ON p.name=g.name WHERE f.group_id=g.id;
ALTER TABLE query_saved_filters ADD CONSTRAINT query_saved_filters_group_id_fkey
  FOREIGN KEY (group_id) REFERENCES permission_groups ON DELETE CASCADE;
DROP TABLE query_group_members;
DROP TABLE query_groups;
