-- A sprint the source of the project closed is taken for a deleted one, and its name stays out of the history as well.
ALTER TABLE board_sprints ADD COLUMN withdrawn boolean NOT NULL DEFAULT false;
