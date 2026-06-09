# OPTIONAL / UNTESTED scaffold — run the udev workspace image as a Coder
# template instead of (or alongside) the dispatcher. The dispatcher in
# ../../dispatcher is the tested control plane; this is here for teams already
# standardized on Coder who want its auth, templates, and per-app subdomains.
#
# It reuses the SAME image and manifest model. The Claude UI, code-server, and
# log search are exposed as coder_app entries (subdomain mode — robust for the
# CloudCLI SPA, which uses absolute asset paths).

terraform {
  required_providers {
    coder      = { source = "coder/coder" }
    kubernetes = { source = "hashicorp/kubernetes" }
  }
}

data "coder_workspace" "me" {}
data "coder_workspace_owner" "me" {}

data "coder_parameter" "repo" {
  name         = "repo"
  display_name = "Git repository"
  type         = "string"
  default      = ""
  mutable      = true
}

data "coder_parameter" "os" {
  name    = "os"
  type    = "string"
  default = "linux"
  option { name = "Linux" value = "linux" }
  option { name = "Windows" value = "windows" }
}

resource "coder_agent" "main" {
  arch = "amd64"
  os   = data.coder_parameter.os.value
  # The image entrypoint (supervisord) is started by the startup script so the
  # Claude UI / code-server / logserver come up under the agent.
  startup_script = <<-EOT
    set -e
    export UDEV_MANIFEST=/etc/udev/project.yaml
    nohup /opt/udev/entrypoint.sh > /tmp/udev.log 2>&1 &
  EOT
}

# Claude UI (CloudCLI) — subdomain app at the workspace root.
resource "coder_app" "claude" {
  agent_id     = coder_agent.main.id
  slug         = "claude"
  display_name = "Claude (CloudCLI)"
  url          = "http://localhost:3001"
  subdomain    = true
  share        = "owner"
  healthcheck { url = "http://localhost:3001/" interval = 5 threshold = 6 }
}

resource "coder_app" "code" {
  agent_id     = coder_agent.main.id
  slug         = "code"
  display_name = "code-server"
  url          = "http://localhost:8080"
  subdomain    = true
  share        = "owner"
}

resource "coder_app" "logs" {
  agent_id     = coder_agent.main.id
  slug         = "logs"
  display_name = "Logs"
  url          = "http://localhost:8090/__logs"
  subdomain    = true
  share        = "owner"
}

resource "kubernetes_deployment" "ws" {
  metadata {
    name      = "coder-${lower(data.coder_workspace_owner.me.name)}-${lower(data.coder_workspace.me.name)}"
    namespace = "coder"
  }
  spec {
    replicas = data.coder_workspace.me.start_count
    selector { match_labels = { "udev/workspace" = data.coder_workspace.me.id } }
    template {
      metadata { labels = { "udev/workspace" = data.coder_workspace.me.id } }
      spec {
        node_selector = { "kubernetes.io/os" = data.coder_parameter.os.value }
        container {
          name    = "workspace"
          image   = "udev/workspace:dev"
          command = ["sh", "-c", coder_agent.main.init_script]
          env {
            name  = "CODER_AGENT_TOKEN"
            value = coder_agent.main.token
          }
          env {
            name  = "UDEV_REPO"
            value = data.coder_parameter.repo.value
          }
        }
      }
    }
  }
}
