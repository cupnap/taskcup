CREATE INDEX CONCURRENTLY IF NOT EXISTS plugin_entity_ordered_range ON plugin_entity_indexes
  (installation_id,entity,index_name,sort_values,key) WHERE sort_values IS NOT NULL;
