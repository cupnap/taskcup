variable "name" {
  type        = string
  default     = "taskcup"
  description = "Unique infrastructure prefix in the AWS account and Region."

  validation {
    condition     = can(regex("^[a-z]([a-z0-9]|-[a-z0-9]){1,23}$", var.name)) && length(var.name) <= 24
    error_message = "Use 2–24 characters, start with a lowercase letter and put each hyphen between alphanumeric characters."
  }
}

variable "region" {
  type        = string
  description = "AWS Region for the existing VPC and Kubernetes workers."
}

variable "vpc_id" {
  type        = string
  description = "Existing VPC ID shared by Kubernetes, PostgreSQL and EFS."
}

variable "private_subnets" {
  type        = map(string)
  description = "Existing private subnet IDs, keyed by Availability Zone, covering every Taskcup worker AZ."

  validation {
    condition     = length(var.private_subnets) >= 2 && length(distinct(values(var.private_subnets))) == length(var.private_subnets)
    error_message = "Provide distinct private subnets in at least two Availability Zones."
  }
}

variable "database_client_security_group_id" {
  type        = string
  description = "Security group used by the Taskcup application and migration pods when connecting to PostgreSQL."
}

variable "storage_client_security_group_id" {
  type        = string
  description = "Security group used by workers when mounting an EFS volume."
}

variable "storage_client_role_arn" {
  type        = string
  description = "IAM role ARN used by the EFS CSI node mount helper for EFS client authentication."
}

variable "namespace" {
  type        = string
  default     = "taskcup"
  description = "Namespace for the Helm release and existing Secrets."

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.namespace))
    error_message = "Use a valid Kubernetes namespace name."
  }
}

variable "db_instance_class" {
  type        = string
  default     = "db.m7g.large"
  description = "RDS PostgreSQL 17 instance type available in the deployment Region."
}

variable "db_initial_storage" {
  type        = number
  default     = 100
  description = "Initial PostgreSQL storage in GiB."
}

variable "db_max_storage" {
  type        = number
  default     = 500
  description = "PostgreSQL storage autoscaling ceiling in GiB."

  validation {
    condition     = var.db_max_storage >= ceil(var.db_initial_storage * 1.1)
    error_message = "The storage autoscaling ceiling must be at least 10 percent above initial storage."
  }
}

variable "db_deletion_protection" {
  type        = bool
  default     = true
  description = "RDS deletion protection."
}
