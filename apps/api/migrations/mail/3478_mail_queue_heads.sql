-- The queue owns its lane classification, so its expression indexes keep their meaning
-- if another module redefines its own lane function.
CREATE FUNCTION mail_queue_lane(notice_owner uuid,digest boolean,bulk_project uuid,security_kind text,verify_address boolean)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE RETURN
  CASE WHEN security_kind IS NOT NULL OR verify_address THEN 'security'
       WHEN notice_owner IS NOT NULL OR digest OR bulk_project IS NOT NULL THEN 'bulk'
       ELSE 'transactional' END;

CREATE SEQUENCE mail_delivery_priority_turn;
CREATE SEQUENCE mail_delivery_age_turn;
CREATE SEQUENCE mail_delivery_arrival_turn;
-- One row per owner and lane. ready_at is the earliest finite delivery; due marks a head whose
-- time has come, and due_since when the owner started waiting for its current turn. Dispatch
-- walks only due heads: by turn order, and every other claim by the longest wait. Owners that
-- join the front of a lane share its turn and keep their arrival order: arrival is the dispatch
-- turn they joined at, arrival_order puts the latest of those that joined at one turn first.
CREATE TABLE mail_delivery_queue_heads (
  lane text NOT NULL CHECK (lane IN ('security','transactional','bulk')),
  queue_owner text NOT NULL,
  last_dispatch bigint NOT NULL DEFAULT nextval('mail_delivery_dispatch_turn'),
  arrival bigint NOT NULL DEFAULT 9223372036854775807,
  arrival_order bigint NOT NULL DEFAULT 0,
  delivery_id uuid,
  ready_at timestamptz,
  due boolean NOT NULL DEFAULT false,
  due_since timestamptz,
  CHECK ((delivery_id IS NULL) = (ready_at IS NULL)),
  CHECK (NOT due OR ready_at IS NOT NULL),
  CHECK (due = (due_since IS NOT NULL)),
  PRIMARY KEY (lane,queue_owner)
);
CREATE INDEX mail_delivery_queue_heads_turn ON mail_delivery_queue_heads(lane,last_dispatch,arrival,arrival_order,queue_owner) WHERE due;
CREATE INDEX mail_delivery_queue_heads_waiting ON mail_delivery_queue_heads(lane,due_since,queue_owner) WHERE due;
CREATE INDEX mail_delivery_queue_heads_wake ON mail_delivery_queue_heads(ready_at) WHERE ready_at IS NOT NULL AND NOT due;
CREATE INDEX mail_delivery_queue_heads_wake_lane ON mail_delivery_queue_heads(lane,ready_at,queue_owner)
  WHERE ready_at IS NOT NULL AND NOT due;

-- The dispatch turn: the position of the latest dispatched owner.
CREATE FUNCTION mail_queue_turn() RETURNS bigint LANGUAGE sql RETURN
  (SELECT last_value FROM mail_delivery_dispatch_turn);

-- Head refreshes a writer could not apply without waiting: the head is held by another transaction,
-- is being created by one, or the writer's snapshot predates the transaction. The dispatcher applies
-- them with a current snapshot, security mail first and bulk mail last. arrival and arrival_order
-- record when the mail was written, so an owner that joins the front through a deferred refresh
-- keeps its place.
CREATE TABLE mail_delivery_head_refreshes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lane text NOT NULL,
  queue_owner text NOT NULL,
  dispatched boolean NOT NULL,
  arrival bigint NOT NULL DEFAULT mail_queue_turn(),
  arrival_order bigint NOT NULL DEFAULT -nextval('mail_delivery_arrival_turn')
);
CREATE INDEX mail_delivery_head_refreshes_order ON mail_delivery_head_refreshes((lane<>'security'),(lane='bulk'),id);
