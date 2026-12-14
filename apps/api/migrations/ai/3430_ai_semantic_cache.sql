CREATE TABLE ai_source_embeddings (
  source text NOT NULL CHECK (source IN ('issue','git','resource')),
  source_id uuid NOT NULL,
  model_key text NOT NULL CHECK (length(model_key)=64),
  fingerprint text NOT NULL CHECK (length(fingerprint)=64),
  embedding vector NOT NULL,
  probe vector(256) NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '30 days'),
  PRIMARY KEY (source,source_id,model_key)
);
CREATE INDEX ai_source_embeddings_probe ON ai_source_embeddings USING hnsw(probe vector_cosine_ops);
CREATE INDEX ai_source_embeddings_expires ON ai_source_embeddings(expires_at,source,source_id,model_key);
