ALTER TABLE views_navigation
  DROP CONSTRAINT views_navigation_kind_check,
  ADD CONSTRAINT views_navigation_kind_check CHECK (kind IN ('project','board','dashboard','filter','plan')) NOT VALID;
