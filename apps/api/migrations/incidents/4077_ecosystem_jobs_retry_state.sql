ALTER TABLE ecosystem_jobs ADD COLUMN last_error text CHECK (char_length(last_error)<=120);
