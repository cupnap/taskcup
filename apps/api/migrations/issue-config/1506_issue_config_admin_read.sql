-- Extend the previous default grant while preserving customized rules.
UPDATE permission_rules SET principals=array_append(principals,'sysadmin')
WHERE action='issue-config.project.manage' AND principals=ARRAY['role:admin'];
