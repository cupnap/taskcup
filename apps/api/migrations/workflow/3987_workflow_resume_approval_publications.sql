-- Resume publications left unfinished by the previous retry limit.
UPDATE workflow_approval_publications SET state='running',ready_at=clock_timestamp() WHERE state='failed';
