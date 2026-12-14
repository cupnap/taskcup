ALTER TABLE ai_jobs DROP CONSTRAINT ai_jobs_feature_check;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_feature_check CHECK (feature IN (
  'description','summary','tql','breakdown','definition','releaseNotes','similar',
  'chat','agent','automationDraft','projectInsights','backlogDraft','semanticSearch'
)) NOT VALID;

CREATE TABLE ai_chat_turns (
  id uuid PRIMARY KEY REFERENCES ai_jobs ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  credential_token_id uuid,
  conversation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decision text CHECK (decision IN ('confirm','reject')),
  result_keys text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX ai_chat_owner_turns ON ai_chat_turns(owner_id,credential_token_id,created_at DESC,id DESC);
CREATE INDEX ai_chat_conversation_turns ON ai_chat_turns(owner_id,credential_token_id,conversation_id,created_at DESC,id DESC);
