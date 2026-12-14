export const projectAttachmentRangeSql = `
  SELECT string_agg(bytes,''::bytea ORDER BY position) AS content FROM (
    SELECT (record->'data'->>'offset')::integer AS position,decode(record->'data'->>'bytes','base64') AS bytes
    FROM site_export_project_upload_records WHERE upload_id=$1 AND record->>'kind'='attachmentChunk'
    AND record->'data'->>'id'=$2 AND (record->'data'->>'offset')::integer >= $3
    AND (record->'data'->>'offset')::integer < $4
  ) chunks HAVING count(DISTINCT position)=$5 AND count(*)=$5
    AND bool_and(position%$6=0 AND octet_length(bytes)=least($6,$7-position))`;
