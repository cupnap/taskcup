import {Inject, Injectable} from '@nestjs/common';
import type {Actor, ProjectSectionsPreference} from '@taskcup/shared';
import {Database} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';

@Injectable()
export class ProjectSections {
  constructor(@Inject(Database) private readonly db: Database) {}

  async read(actor: Actor): Promise<ProjectSectionsPreference> {
    const {rows: [saved]} = await this.db.pool.query<ProjectSectionsPreference>(
      'SELECT sections FROM views_project_sections WHERE user_id=$1', [actor.id]);
    return saved ?? {sections: null};
  }

  async change(actor: Actor, sections: string[]): Promise<ProjectSectionsPreference> {
    await this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      await client.query(`INSERT INTO views_project_sections(user_id,sections) VALUES($1,$2)
        ON CONFLICT(user_id) DO UPDATE SET sections=excluded.sections`, [actor.id, sections]);
    });
    return {sections};
  }
}
