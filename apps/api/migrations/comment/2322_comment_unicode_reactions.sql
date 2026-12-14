ALTER TABLE issue_comment_reactions DROP CONSTRAINT issue_comment_reactions_reaction_check;
ALTER TABLE issue_comment_reactions ADD CONSTRAINT issue_comment_reactions_reaction_check
  CHECK (char_length(reaction) BETWEEN 1 AND 16) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name)
VALUES ('comment.validate_reaction','issue_comment_reactions','issue_comment_reactions_reaction_check');
