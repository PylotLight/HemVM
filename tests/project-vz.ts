// bun tests/project-vz.ts — isolated Mac integration test for a project-capable
// signed guest. Accept the same HEMVM_BOOTSTRAP_* and pin overrides as start.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const cli = process.env.HEMVM_TEST_CLI || join(import.meta.dir, "../bin/hemvm");
const home = realpathSync(mkdtempSync("/tmp/hemvm-project-"));
const project = join(home, "demo project");
const work = join(home, ".hemlin-vm/share");
const env = { ...process.env, HOME: home, DOCKER_CONFIG: join(home, ".docker"), HEMVM_INSTANCE: "share" };
for (const key of ["HEMLIN_INSTANCE", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH", "KUBECONFIG", "HEMVM_PROJECT_MODE", "HEMVM_PROJECT"]) delete env[key];

function run(cmd: string[], input?: string, extra: Record<string, string> = {}) {
  const result = Bun.spawnSync(cmd, { env: { ...env, ...extra }, stdin: input ? Buffer.from(input) : "ignore",
    timeout: 300_000 });
  assert.equal(result.exitCode, 0, result.stdout.toString() + result.stderr.toString());
  return result.stdout.toString().trim();
}

const kubectl = ["kubectl", "--kubeconfig", join(work, "kubeconfig")];
const image = "busybox:1.37.0-musl";
mkdirSync(project);
writeFileSync(join(project, "input"), "from-mac");
for (const mode of ["ro", "rw"]) {
  try {
    run([cli, "-p", "share", "start", "-k", "--no-activate"], undefined,
      mode === "ro" ? { HEMVM_PROJECT: project } : { HEMVM_PROJECT: project, HEMVM_PROJECT_MODE: mode });
    const probe = (name: string) => 'test "$(cat /src/input)" = from-mac && ' +
      (mode === "ro" ? `! touch /src/${name}` : `echo ${name} > /src/${name}`);
    // Request writable binds in both modes so a read-only success depends
    // on actual share permissions, not a container-side read-only flag.
    run(["docker", "--host", "unix://" + join(work, "docker.sock"), "run", "--rm",
      "--mount", "type=bind,src=/run/project,dst=/src", image, "sh", "-ec", probe("docker")]);
    const name = "share-" + mode;
    run([...kubectl, "create", "-f", "-"], JSON.stringify({
      apiVersion: "v1", kind: "Pod", metadata: { name },
      spec: { restartPolicy: "Never", automountServiceAccountToken: false,
        containers: [{ name, image, imagePullPolicy: "Never", command: ["sh", "-ec", probe("pod")],
          volumeMounts: [{ name: "project", mountPath: "/src" }] }],
        volumes: [{ name: "project", hostPath: { path: "/run/project", type: "Directory" } }] },
    }));
    run([...kubectl, "wait", "--for=jsonpath={.status.phase}=Succeeded", "pod/" + name, "--timeout=90s"]);
    for (const file of ["docker", "pod"]) {
      const path = join(project, file);
      if (mode === "rw") assert.equal(readFileSync(path, "utf8").trim(), file);
      else assert.equal(await Bun.file(path).exists(), false);
    }
  } finally {
    // Leave the scratch disk in place if shutdown fails.
    run([cli, "-p", "share", "stop"]);
  }
}
rmSync(home, { recursive: true, force: true });
console.log("Docker binds and Kubernetes hostPath passed in both project modes");
