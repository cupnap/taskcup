import {tokenAllows} from '@taskcup/shared';
import {registerIssueExtension} from '../issues';

registerIssueExtension({key:'sprintNames',readAction:'board.view',
  readExpression:{presentWhen:`EXISTS (SELECT FROM board_imported_sprint_members m WHERE m.issue_id=i.id)`},
  async present(issues,actor,client) {
    if (!tokenAllows(actor,'board.read')) return new Map();
    const {rows}=await client.query<{id:string;names:string[]}>(`
      SELECT i.id,array_agg(s.name ORDER BY s.completed_at NULLS LAST,s.id) AS names FROM issues i
      JOIN LATERAL (
        SELECT i.board_sprint_id AS id UNION
        SELECT m.sprint_id FROM board_imported_sprint_members m JOIN board_sprints closed
          ON closed.id=m.sprint_id AND closed.status='completed' WHERE m.issue_id=i.id
      ) retained ON retained.id IS NOT NULL
      JOIN board_sprints s ON s.id=retained.id AND s.project_id=i.project_id AND s.deleted_at IS NULL
      JOIN boards board ON board.id=s.board_id AND board.project_id=i.project_id AND board.filter_id IS NULL
        AND board.location_user_id IS NULL AND coalesce(board.location_project_id,board.project_id)=i.project_id
      WHERE i.id=ANY($1) GROUP BY i.id`,[issues.map(i=>i.id)]);
    return new Map(rows.map(row=>[row.id,row.names]));
  },
});
