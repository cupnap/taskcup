INSERT INTO outbox_consumers(consumer,writer_xid,position,start_snapshot)
SELECT lane.consumer,old.writer_xid,old.position,old.start_snapshot FROM outbox_consumers old
CROSS JOIN (VALUES ('mail.enqueue.security'),('mail.enqueue.bulk')) lane(consumer)
WHERE old.consumer='mail.enqueue'
ON CONFLICT DO NOTHING;

UPDATE outbox_dead_letters SET consumer='mail.enqueue.security'
WHERE consumer='mail.enqueue' AND type IN (
  'access-requests.invited','mfa.security.notice','mail.verification.requested','security-verification.delivery.requested'
);

UPDATE outbox_dead_letters SET consumer='mail.enqueue.bulk'
WHERE consumer='mail.enqueue' AND type='bulk.completed';
