ALTER TABLE board_columns
  ADD COLUMN wip_minimum integer CHECK (wip_minimum >= 0),
  ADD CONSTRAINT board_columns_wip_bounds CHECK (wip_minimum IS NULL OR wip_limit IS NULL OR wip_minimum <= wip_limit);
