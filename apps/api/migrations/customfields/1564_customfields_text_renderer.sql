-- Existing scalar values remain literal text. Visual documents use the
-- existing JSONB value column and keep a searchable projection in text_value.
ALTER TABLE customfield_definitions ADD COLUMN renderer text,
  ADD CONSTRAINT customfields_text_renderer CHECK (
    renderer IS NULL OR (kind IN ('text','textarea') AND renderer IN ('rich','plain'))
  );
