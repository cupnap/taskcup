mock_provider "aws" {}

variables {
  region                            = "eu-west-1"
  vpc_id                            = "vpc-0123456789abcdef0"
  private_subnets                   = { "eu-west-1a" = "subnet-0123456789abcdef0", "eu-west-1b" = "subnet-0123456789abcdef1" }
  database_client_security_group_id = "sg-0123456789abcdef0"
  storage_client_security_group_id  = "sg-0123456789abcdef1"
  storage_client_role_arn           = "arn:aws:iam::123456789012:role/taskcup-workers"
}

run "fault_tolerant_database" {
  command = plan

  assert {
    condition     = aws_db_instance.taskcup.multi_az
    error_message = "PostgreSQL must survive loss of an Availability Zone"
  }

  assert {
    condition     = aws_db_instance.taskcup.engine_version == "17" && aws_db_instance.taskcup.storage_encrypted && !aws_db_instance.taskcup.publicly_accessible
    error_message = "The database must use private encrypted PostgreSQL 17"
  }

  assert {
    condition     = contains([for setting in aws_db_parameter_group.taskcup.parameter : "${setting.name}=${setting.value}"], "rds.force_ssl=1")
    error_message = "The database must require TLS"
  }

  assert {
    condition     = aws_db_instance.taskcup.manage_master_user_password && aws_db_instance.taskcup.deletion_protection && aws_db_instance.taskcup.backup_retention_period == 14
    error_message = "The database must use managed owner credentials, deletion protection and backups"
  }

  assert {
    condition     = aws_efs_file_system.taskcup.encrypted && length(aws_efs_mount_target.taskcup) == 2 && length(aws_efs_access_point.taskcup) == 2
    error_message = "Shared storage must be encrypted across both zones with separate access points"
  }

  assert {
    condition     = yamldecode(output.helm_storage_values) == { assets = { claim = "taskcup-assets" }, attachments = { claim = "taskcup-attachments" } }
    error_message = "The Helm overlay must refer to distinct shared volumes"
  }
}

run "reject_single_az" {
  command = plan

  variables {
    private_subnets = { "eu-west-1a" = "subnet-0123456789abcdef0" }
  }

  expect_failures = [var.private_subnets]
}

run "retained_storage_manifests" {
  command = plan

  override_resource {
    target          = aws_efs_file_system.taskcup
    override_during = plan
    values = {
      id  = "fs-0123456789abcdef0"
      arn = "arn:aws:elasticfilesystem:eu-west-1:123456789012:file-system/fs-0123456789abcdef0"
    }
  }

  override_resource {
    target          = aws_efs_access_point.taskcup["assets"]
    override_during = plan
    values = {
      id  = "fsap-0123456789abcdef0"
      arn = "arn:aws:elasticfilesystem:eu-west-1:123456789012:access-point/fsap-0123456789abcdef0"
    }
  }

  override_resource {
    target          = aws_efs_access_point.taskcup["attachments"]
    override_during = plan
    values = {
      id  = "fsap-0123456789abcdef1"
      arn = "arn:aws:elasticfilesystem:eu-west-1:123456789012:access-point/fsap-0123456789abcdef1"
    }
  }

  assert {
    condition = alltrue([
      for document in split("---\n", output.kubernetes_storage) :
      yamldecode(document).spec.accessModes[0] == "ReadWriteMany"
    ]) && length(split("---\n", output.kubernetes_storage)) == 4
    error_message = "Expect two persistent volumes and two claims with shared access"
  }

  assert {
    condition = alltrue([
      for document in split("---\n", output.kubernetes_storage) :
      contains(yamldecode(document).spec.mountOptions, "tls") &&
      contains(yamldecode(document).spec.mountOptions, "iam") &&
      yamldecode(document).spec.persistentVolumeReclaimPolicy == "Retain" &&
      yamldecode(document).spec.claimRef.namespace == "taskcup"
      if yamldecode(document).kind == "PersistentVolume"
    ])
    error_message = "Shared files require IAM-authenticated TLS, retained volumes and binding to the deployment namespace"
  }

  assert {
    condition     = strcontains(output.kubernetes_storage, "fs-0123456789abcdef0::fsap-0123456789abcdef0") && strcontains(output.kubernetes_storage, "fs-0123456789abcdef0::fsap-0123456789abcdef1")
    error_message = "Attachments and web assets must mount distinct EFS access points"
  }
}
