import type {Pool, PoolClient} from 'pg';
import {defaultEditorSettings, type EditorField, type EditorRenderer, type EditorSettings} from '@taskcup/shared';

export const editorRendererColumns = 'description_renderer AS description, comment_renderer AS comment';

export async function lockEditorRenderer(client: PoolClient, projectId: string, field: string, exclusive = false) {
  const lock = exclusive ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
  await client.query(`SELECT ${lock}(hashtextextended($1, 0))`, ['editor.renderer:' + projectId.toLowerCase() + ':' + field]);
}

export async function readEditorRenderers(client: Pick<Pool | PoolClient, 'query'>, projectId: string): Promise<EditorSettings['renderers']> {
  const {rows: [row]} = await client.query<EditorSettings['renderers']>(
    `SELECT ${editorRendererColumns} FROM editor_settings WHERE project_id=$1`, [projectId],
  );
  return row ?? {...defaultEditorSettings.renderers};
}

export async function readEditorRenderer(client: Pick<Pool | PoolClient, 'query'>, projectId: string, field: EditorField): Promise<EditorRenderer> {
  return (await readEditorRenderers(client, projectId))[field];
}
