CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS mail_notice_once ON mail_delivery(notice_template,notice_reference,user_id) WHERE notice_template IS NOT NULL;
