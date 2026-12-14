-- Inserts without an explicit preference use the compatibility trigger from 4250.
ALTER TABLE users ALTER COLUMN language DROP DEFAULT;
