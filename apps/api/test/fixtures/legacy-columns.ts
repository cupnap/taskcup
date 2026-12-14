import type {Pool} from 'pg';

// Capture the complete legacy projection before upgrading. Dropping or changing
// an original column must fail the snapshot even if new modules extend the table.
export async function legacyColumns(pool: Pool, table: string) {
  const quote = (name: string) => '"' + name.replaceAll('"','""') + '"';
  const {fields} = await pool.query('SELECT * FROM ' + quote(table) + ' LIMIT 0');
  return fields.map(field => quote(field.name)).join(',');
}
