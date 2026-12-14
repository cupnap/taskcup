import pathlib
import subprocess
import sys

import yaml


ROOT = pathlib.Path(__file__).resolve().parent
IMAGE = "alpine/helm:3.17.3"


def helm(*args, check=True):
    return subprocess.run(
        ["docker", "run", "--rm", "--network", "none", "--mount",
         f"type=bind,source={ROOT},target=/helm,readonly", IMAGE, *args],
        check=check, text=True, capture_output=True,
    )


def render(*args):
    output = helm(
        "template", "taskcup", "/helm/taskcup", "--namespace", "taskcup",
        "-f", "/helm/test-values.yaml", *args,
    ).stdout
    documents = [document for document in yaml.safe_load_all(output) if document]
    return {
        **{document["kind"]: document for document in documents if document["kind"] != "Service"},
        "Services": {document["metadata"]["name"]: document for document in documents if document["kind"] == "Service"},
    }


def ingress_paths(manifests):
    return {entry["path"]: entry for entry in manifests["Ingress"]["spec"]["rules"][0]["http"]["paths"]}


def backend_service(manifests, path):
    name = ingress_paths(manifests)[path]["backend"]["service"]["name"]
    return manifests["Services"][name]["spec"]


def test_private_startup():
    manifests = render()
    assert "Ingress" not in manifests, "a new installation publishes Ingress before setup"
    assert all(service["spec"]["type"] == "ClusterIP" for service in manifests["Services"].values())
    containers = manifests["Deployment"]["spec"]["template"]["spec"]["containers"]
    api = next(container for container in containers if container["name"] == "api")
    assert api["envFrom"] == [{"secretRef": {"name": "taskcup-runtime"}}]
    print("a new installation stays private and can read a setup code from its runtime Secret")


def test_release_images():
    def check(version, api_image, web_image, *args):
        manifests = render(*args)
        pod = manifests["Deployment"]["spec"]["template"]["spec"]
        containers = {container["name"]: container for container in pod["containers"]}
        migration = manifests["Job"]["spec"]["template"]["spec"]["containers"][0]
        assert containers["api"]["image"] == migration["image"] == api_image
        assert containers["web"]["image"] == web_image
        for container in [containers["api"], migration]:
            assert {"name": "TASKCUP_RELEASE_VERSION", "value": version} in container["env"]

    check("1.1.0", "ghcr.io/cupnap/taskcup-api:1.1.0", "ghcr.io/cupnap/taskcup-web:1.1.0")
    check("1.2.3", "ghcr.io/cupnap/taskcup-api:1.2.3", "ghcr.io/cupnap/taskcup-web:1.2.3",
          "--set-string", "releaseVersion=1.2.3")
    check("1.2.3", "registry.example.test/taskcup-api:1.2.3", "registry.example.test/taskcup-web:1.2.3",
          "--set-string", "releaseVersion=1.2.3,images.api=registry.example.test/taskcup-api:1.2.3,"
          "images.web=registry.example.test/taskcup-web:1.2.3,images.overrideVersion=1.2.3")
    print("Helm pulls the published API, web and migration images by default and supports version and image overrides")


def test_ha(manifests):
    assert "Deployment" in manifests, "chart does not provide an active-active deployment"
    deployment = manifests["Deployment"]["spec"]
    assert deployment["replicas"] >= 2
    assert deployment["strategy"]["rollingUpdate"] == {"maxSurge": 1, "maxUnavailable": 0}
    assert deployment["minReadySeconds"] > 0
    assert manifests["PodDisruptionBudget"]["spec"]["minAvailable"] == 1
    pod = deployment["template"]["spec"]
    assert pod["terminationGracePeriodSeconds"] >= 60
    assert pod["automountServiceAccountToken"] is False
    assert pod["topologySpreadConstraints"][0]["topologyKey"] == "kubernetes.io/hostname"
    containers = {container["name"]: container for container in pod["containers"]}
    assert set(containers) == {"api", "web", "proxy"}
    api = containers["api"]
    assert api["livenessProbe"]["httpGet"]["path"] == "/api/health/live"
    assert api["readinessProbe"]["httpGet"]["path"] == "/api/health/ready"
    api_env = {entry["name"]: entry for entry in api["env"]}
    assert api_env["APP_ORIGIN"]["value"] == "https://taskcup.example.test"
    assert api_env["DATABASE_URL"]["valueFrom"]["secretKeyRef"]["name"] == "taskcup-db"
    assert api_env["TRUSTED_PROXY_HOST"]["value"] == "127.0.0.1"
    web_env = {entry["name"]: entry["value"] for entry in containers["web"]["env"]}
    assert web_env == {"APP_ORIGIN": "https://taskcup.example.test", "TASKCUP_ADMISSION_ORIGIN": "http://127.0.0.1:8081"}
    claims = {
        volume["persistentVolumeClaim"]["claimName"]
        for volume in pod["volumes"] if "persistentVolumeClaim" in volume
    }
    assert claims == {"taskcup-assets", "taskcup-attachments"}
    service = backend_service(manifests, "/")
    assert service["type"] == "ClusterIP"
    assert service["ports"][0]["targetPort"] == "proxy"
    ingress = manifests["Ingress"]["spec"]
    assert ingress["tls"] == [{"hosts": ["taskcup.example.test"], "secretName": "taskcup-certificate"}]
    peer = manifests["NetworkPolicy"]["spec"]["ingress"][0]["from"][0]
    assert peer["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "gateway"
    assert peer["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "gateway"}
    print("HA deployment routes exclusively through the verified TLS edge and shared volumes")


def test_status_during_database_outage(manifests):
    application = backend_service(manifests, "/")
    assert not application.get("publishNotReadyAddresses", False)
    paths = ingress_paths(manifests)
    assert "/status" in paths, "public status falls through to the database-gated application Service"
    assert set(paths) == {"/", "/status", "/status/", "/api/status", "/api/status/", "/frame-policy.js", "/assets"}
    status = backend_service(manifests, "/status")
    assert status["publishNotReadyAddresses"] is True
    assert status["ports"][0]["targetPort"] == "public-status"
    for path in set(paths) - {"/"}:
        assert backend_service(manifests, path) is status
        assert paths[path]["pathType"] == {"/assets": "Prefix", "/frame-policy.js": "ImplementationSpecific"}.get(path, "Exact")
    print("only the status page, its endpoint and application static assets reach unready Pods")


def test_migration(manifests):
    assert "Job" in manifests, "chart has no serialized migration before rollout"
    job = manifests["Job"]
    assert job["metadata"]["annotations"]["helm.sh/hook"] == "pre-install,pre-upgrade"
    assert job["spec"]["parallelism"] == 1
    assert job["spec"]["completions"] == 1
    migration = job["spec"]["template"]["spec"]["containers"][0]
    assert "command" not in migration
    assert migration["args"] == ["node", "apps/api/dist/migrate.js"]
    rolling = render("--is-upgrade")["Job"]["spec"]["template"]["spec"]["containers"][0]
    assert "command" not in rolling
    assert rolling["args"] == [*migration["args"], "--rolling"]
    assert rolling["image"] == migration["image"]
    print("a serialized pre-upgrade Job uses the target image in rolling migration mode")


def test_private_tls():
    results = render("--set", "ingress.enabled=true,ingress.upstreamTLSSecret=taskcup-backend-certificate")
    assert backend_service(results, "/")["ports"][0]["name"] == "https"
    assert backend_service(results, "/status")["ports"][0]["name"] == "https"
    assert ingress_paths(results)["/"]["backend"]["service"]["port"]["name"] == "https"
    config = results["ConfigMap"]["data"]["haproxy.cfg"]
    assert "bind :8082 ssl crt /etc/taskcup/proxy-tls/tls.pem ssl-min-ver TLSv1.2" in config
    assert "bind :8083 ssl crt /etc/taskcup/proxy-tls/tls.pem ssl-min-ver TLSv1.2" in config
    pod = results["Deployment"]["spec"]["template"]["spec"]
    assert any(volume.get("secret", {}).get("secretName") == "taskcup-backend-certificate" for volume in pod["volumes"])
    proxy = next(container for container in pod["containers"] if container["name"] == "proxy")
    assert proxy["readinessProbe"]["httpGet"]["scheme"] == "HTTPS"
    print("optional pod ingress uses TLS 1.2+, a mounted certificate and HTTPS probes")


def test_rejections():
    for invalid in [
        "replicas=1",
        "releaseVersion=latest",
        "releaseVersion=1.2.3+build",
        "images.api=taskcup-api:latest",
        "releaseVersion=1.2.3,images.api=taskcup-api:1.1.0,images.overrideVersion=1.1.0",
        "ingress.host=*.example.test",
        "attachments.claim=",
        "attachments.claim=taskcup-assets",
        "ingress.controllerLabels.app\\.kubernetes\\.io/name=",
        "apiEnv.TASKCUP_SETUP_CODE=configuration-value",
        "proxy.apiConnectionsPerPod=0",
        "proxy.queueTimeoutMs=60000",
    ]:
        result = helm("template", "taskcup", "/helm/taskcup", "-f", "/helm/test-values.yaml",
                      "--set", invalid, check=False)
        assert result.returncode != 0, f"Helm accepted unsafe settings {invalid}"
    print("Helm rejects single replicas, latest image tags, unsafe selectors and invalid proxy limits")


def check_proxy(manifests):
    config = manifests["ConfigMap"]["data"]["haproxy.cfg"]
    subprocess.run(
        ["docker", "run", "--rm", "--network", "none", "-i", "--user", "1000:1000",
         "--mount", f"type=bind,source={ROOT}/proxy-smoke.sh,target=/proxy-smoke.sh,readonly",
         "--entrypoint", "sh", "haproxy:3.0-alpine", "/proxy-smoke.sh"],
        input=config, text=True, check=True,
    )


def main():
    test_release_images()
    test_private_startup()
    manifests = render("--set", "ingress.enabled=true")
    for check in [test_ha, test_status_during_database_outage, test_migration]:
        check(manifests)
    test_private_tls()
    test_rejections()
    print(helm("lint", "/helm/taskcup", "-f", "/helm/test-values.yaml").stdout, end="")
    guarded = render("--set", "proxy.maxConnections=512,proxy.apiConnectionsPerPod=1,"
                     "proxy.websocketConnectionsPerPod=7,proxy.queueTimeoutMs=250")
    config = guarded["ConfigMap"]["data"]["haproxy.cfg"]
    assert "maxconn 512" in config and "timeout queue 250ms" in config
    assert "server api 127.0.0.1:3000 maxconn 7" in config
    check_proxy(guarded)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        print(error.stderr, file=sys.stderr)
        raise
