import {Inject, Injectable} from '@nestjs/common';
import {sidebarSectionSchema, type Actor, type SidebarSection} from '@taskcup/shared';
import {Database} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';

@Injectable()
export class ViewSidebar {
  constructor(@Inject(Database) private readonly db: Database) {}

  async read(actor: Actor) {
    const {rows: [row]} = await this.db.pool.query<{sections: SidebarSection[]}>(
      'SELECT sections FROM views_sidebar WHERE user_id=$1', [actor.id]);
    return row ?? {sections: sidebarSectionSchema.options};
  }

  async change(actor: Actor, sections: SidebarSection[]) {
    await this.db.transaction(async ({client}) => {
      await requireLiveMutationToken(client, actor);
      await client.query(`INSERT INTO views_sidebar(user_id,sections) VALUES($1,$2)
        ON CONFLICT(user_id) DO UPDATE SET sections=excluded.sections`, [actor.id, sections]);
    });
    return {sections};
  }
}
