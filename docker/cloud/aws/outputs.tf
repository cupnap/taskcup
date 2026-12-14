locals {
  claims = {
    for name in keys(aws_efs_access_point.taskcup) : name => "${var.name}-${name}"
  }
}

output "postgresql" {
  description = "PostgreSQL endpoint and managed owner credential reference for database bootstrap."
  value = {
    host                     = aws_db_instance.taskcup.address
    port                     = aws_db_instance.taskcup.port
    database                 = aws_db_instance.taskcup.db_name
    sslmode                  = "verify-full"
    master_user_secret_arn   = aws_db_instance.taskcup.master_user_secret[0].secret_arn
    certificate_authority_id = aws_db_instance.taskcup.ca_cert_identifier
  }
}

output "helm_storage_values" {
  description = "Values overlay for the cluster's shared attachment and asset claims."
  value       = yamlencode({ for name, claim in local.claims : name => { claim = claim } })
}

output "kubernetes_storage" {
  description = "Retained Kubernetes PVs and PVCs that mount the EFS access points using TLS and IAM."
  value = join("---\n", flatten([
    for name, point in aws_efs_access_point.taskcup : [
      yamlencode({
        apiVersion = "v1"
        kind       = "PersistentVolume"
        metadata   = { name = local.claims[name] }
        spec = {
          capacity                      = { storage = "1Gi" }
          volumeMode                    = "Filesystem"
          accessModes                   = ["ReadWriteMany"]
          persistentVolumeReclaimPolicy = "Retain"
          storageClassName              = ""
          claimRef = {
            namespace = var.namespace
            name      = local.claims[name]
          }
          mountOptions = ["tls", "iam"]
          csi = {
            driver       = "efs.csi.aws.com"
            volumeHandle = "${aws_efs_file_system.taskcup.id}::${point.id}"
          }
        }
      }),
      yamlencode({
        apiVersion = "v1"
        kind       = "PersistentVolumeClaim"
        metadata = {
          name      = local.claims[name]
          namespace = var.namespace
        }
        spec = {
          accessModes      = ["ReadWriteMany"]
          storageClassName = ""
          volumeName       = local.claims[name]
          resources        = { requests = { storage = "1Gi" } }
        }
      })
    ]
  ]))
}
