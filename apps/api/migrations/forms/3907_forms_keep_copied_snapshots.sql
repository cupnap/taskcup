-- An issue copy retains its form snapshot when the source project is deleted.
ALTER TABLE issue_forms DROP CONSTRAINT issue_forms_template_id_fkey;
