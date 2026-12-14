-- Uncounted remote links (before links.remote_counts completes) are kept per issue here, so TQL adds them
-- with a keyed join instead of aggregating the links on every query. links_shift_count moves each link's
-- contribution between this table and the issue as it is inserted, edited, counted or removed.
CREATE TABLE links_pending_counts (
  issue_id uuid PRIMARY KEY,
  external integer NOT NULL CHECK (external > 0),
  pages integer NOT NULL CHECK (pages >= 0),
  designs integer NOT NULL CHECK (designs >= 0)
);

INSERT INTO links_pending_counts(issue_id,external,pages,designs)
SELECT issue_id,count(*)::int,(count(*) FILTER (WHERE kind='page'))::int,(count(*) FILTER (WHERE kind='design'))::int
FROM issue_remote_links WHERE NOT counted GROUP BY issue_id;

CREATE FUNCTION links_shift_count(target uuid, link_kind text, link_counted boolean, delta integer) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF link_counted THEN
    UPDATE issues SET external_link_count=external_link_count+delta,
      linked_page_count=linked_page_count+delta*(link_kind='page')::integer,
      linked_design_count=linked_design_count+delta*(link_kind='design')::integer
    WHERE id=target;
  ELSIF delta>0 THEN
    INSERT INTO links_pending_counts AS p VALUES(target,1,(link_kind='page')::integer,(link_kind='design')::integer)
    ON CONFLICT (issue_id) DO UPDATE SET external=p.external+1,pages=p.pages+excluded.pages,designs=p.designs+excluded.designs;
  ELSE
    DELETE FROM links_pending_counts WHERE issue_id=target AND external<=1;
    UPDATE links_pending_counts SET external=external-1,pages=pages-(link_kind='page')::integer,
      designs=designs-(link_kind='design')::integer
    WHERE issue_id=target;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION links_adjust_remote_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.issue_id=OLD.issue_id AND NEW.kind=OLD.kind AND NEW.counted=OLD.counted THEN
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' THEN PERFORM links_shift_count(OLD.issue_id,OLD.kind,OLD.counted,-1); END IF;
  IF TG_OP<>'DELETE' THEN PERFORM links_shift_count(NEW.issue_id,NEW.kind,NEW.counted,1); END IF;
  RETURN NULL;
END;
$$;
