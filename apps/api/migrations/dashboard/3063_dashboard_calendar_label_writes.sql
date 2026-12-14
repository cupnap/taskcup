-- Both label indexes record new MVCC tuples. Insert into their posting trees
-- directly so ordinary issue edits do not also write a second pending list.
ALTER INDEX issues_by_labels SET (fastupdate=off);
