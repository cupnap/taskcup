-- taskcup:batched
DO $$
DECLARE
  after_row plugin_entity_indexes%ROWTYPE;
  entry plugin_entity_indexes%ROWTYPE;
  present boolean;
BEGIN
  after_row.installation_id := '00000000-0000-0000-0000-000000000000';
  after_row.entity := '';
  after_row.index_name := '';
  after_row.indexed_values := '{}';
  after_row.key := '';
  LOOP
    present := false;
    FOR entry IN
      SELECT * FROM plugin_entity_indexes i
      WHERE (i.installation_id,i.entity,i.index_name,i.indexed_values,i.key) >
        (after_row.installation_id,after_row.entity,after_row.index_name,after_row.indexed_values,after_row.key)
        AND i.sort_values IS NULL
      ORDER BY i.installation_id,i.entity,i.index_name,i.indexed_values,i.key LIMIT 256 FOR UPDATE
    LOOP
      UPDATE plugin_entity_indexes SET sort_values=plugin_entity_index_ordering(
        entry.installation_id,entry.entity,entry.index_name,entry.indexed_values)
      WHERE (installation_id,entity,index_name,indexed_values,key)=
        (entry.installation_id,entry.entity,entry.index_name,entry.indexed_values,entry.key);
      after_row := entry;
      present := true;
    END LOOP;
    EXIT WHEN NOT present;
    COMMIT;
  END LOOP;
END;
$$;
