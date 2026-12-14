terraform {
  required_version = ">= 1.9, < 2.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "5.100.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Application = var.name
      ManagedBy   = "Terraform"
    }
  }
}

resource "aws_security_group" "database" {
  name_prefix = "${var.name}-postgres-"
  description = "PostgreSQL access from Taskcup workloads"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "database" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = var.database_client_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}

resource "aws_db_subnet_group" "taskcup" {
  name       = var.name
  subnet_ids = values(var.private_subnets)
}

resource "aws_db_parameter_group" "taskcup" {
  name_prefix = "${var.name}-postgres17-"
  family      = "postgres17"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  parameter {
    name  = "ssl_min_protocol_version"
    value = "TLSv1.2"
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "taskcup" {
  identifier                  = var.name
  db_name                     = "taskcup"
  engine                      = "postgres"
  engine_version              = "17"
  instance_class              = var.db_instance_class
  allocated_storage           = var.db_initial_storage
  max_allocated_storage       = var.db_max_storage
  storage_type                = "gp3"
  storage_encrypted           = true
  username                    = "taskcup_owner"
  manage_master_user_password = true
  multi_az                    = true
  auto_minor_version_upgrade  = true
  publicly_accessible         = false
  db_subnet_group_name        = aws_db_subnet_group.taskcup.name
  vpc_security_group_ids      = [aws_security_group.database.id]
  parameter_group_name        = aws_db_parameter_group.taskcup.name
  backup_retention_period     = 14
  copy_tags_to_snapshot       = true
  deletion_protection         = var.db_deletion_protection
  final_snapshot_identifier   = "${var.name}-final"
}

resource "aws_security_group" "shared_storage" {
  name_prefix = "${var.name}-efs-"
  description = "NFS access from Kubernetes worker nodes"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "shared_storage" {
  security_group_id            = aws_security_group.shared_storage.id
  referenced_security_group_id = var.storage_client_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = 2049
  to_port                      = 2049
}

resource "aws_efs_file_system" "taskcup" {
  creation_token   = var.name
  encrypted        = true
  throughput_mode  = "elastic"
  performance_mode = "generalPurpose"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_efs_backup_policy" "taskcup" {
  file_system_id = aws_efs_file_system.taskcup.id

  backup_policy {
    status = "ENABLED"
  }
}

resource "aws_efs_mount_target" "taskcup" {
  for_each        = var.private_subnets
  file_system_id  = aws_efs_file_system.taskcup.id
  subnet_id       = each.value
  security_groups = [aws_security_group.shared_storage.id]
}

resource "aws_efs_access_point" "taskcup" {
  for_each       = toset(["attachments", "assets"])
  file_system_id = aws_efs_file_system.taskcup.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/${each.key}"

    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "0770"
    }
  }
}

resource "aws_efs_file_system_policy" "taskcup" {
  file_system_id = aws_efs_file_system.taskcup.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyPlaintext"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite", "elasticfilesystem:ClientRootAccess"]
        Resource  = aws_efs_file_system.taskcup.arn
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "AllowCsiMountsThroughAccessPoints"
        Effect    = "Allow"
        Principal = { AWS = var.storage_client_role_arn }
        Action    = ["elasticfilesystem:ClientMount", "elasticfilesystem:ClientWrite"]
        Resource  = aws_efs_file_system.taskcup.arn
        Condition = {
          Bool         = { "elasticfilesystem:AccessedViaMountTarget" = "true" }
          StringEquals = { "elasticfilesystem:AccessPointArn" = [for point in aws_efs_access_point.taskcup : point.arn] }
        }
      }
    ]
  })
}
