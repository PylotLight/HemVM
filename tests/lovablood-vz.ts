// bun tests/lovablood-vz.ts [reviewed-lovablood-checkout]
// Live, opt-in test. Uses a temporary HOME, fresh signed guest and explicit socket.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const cli = resolve(process.env.HEMVM_TEST_CLI || join(import.meta.dir, "../bin/hemvm"));
const source = Bun.argv[2] && realpathSync(Bun.argv[2]);
assert(Bun.argv.length <= 3 && (!source || (existsSync(join(source, "Dockerfile")) &&
  existsSync(join(source, "scripts/docker.sh")))), "Expected a Lovablood checkout");
assert(process.platform === "darwin" && process.arch === "arm64", "Requires an Apple silicon Mac");
for (const port of [4600, 4601, 14600]) {
  const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
  probe.stop(true);
}
const home = mkdtempSync("/private/tmp/hemvm-studio-");
const work = join(home, ".hemvm/studio");
const dockerConfig = join(home, ".docker");
const pluginDirs = [
  "/opt/homebrew/lib/docker/cli-plugins",
  "/usr/local/lib/docker/cli-plugins",
  "/usr/libexec/docker/cli-plugins",
].filter((dir) => existsSync(dir));
if (pluginDirs.length > 0) {
  mkdirSync(dockerConfig, { recursive: true });
  writeFileSync(join(dockerConfig, "config.json"), JSON.stringify({ cliPluginsExtraDirs: pluginDirs }) + "\n");
}
const env = { PATH: process.env.PATH, HOME: home, DOCKER_CONFIG: dockerConfig, DOCKER_BUILDKIT: "1" };
const vm = [cli, "-p", "studio"];
const docker = ["docker", "--host", "unix://" + join(work, "docker.sock")];
function run(cmd: string[], input?: string, timeout = 180_000) {
  const result = Bun.spawnSync(cmd, { env, timeout, stdin: input ? Buffer.from(input) : "ignore",
    stderr: "inherit" });
  assert.equal(result.exitCode, 0, cmd.join(" ") + "\n" + result.stdout.toString());
  return result.stdout.toString().trim();
}

async function waitFor(port: number, expected: RegExp | null) {
  const deadline = Date.now() + 30_000;
  do {
    const result = Bun.spawnSync(["curl", "-q", "--noproxy", "*", "-fs", "--max-time", "2",
      `http://127.0.0.1:${port}/`], { env });
    // curl 7 means the listener has gone. A broken upstream alone is insufficient.
    if (expected ? result.exitCode === 0 && expected.test(result.stdout.toString()) : result.exitCode === 7) return;
    await Bun.sleep(300);
  } while (Date.now() < deadline);
  throw Error(`Port ${port} did not ${expected ? "serve the expected response" : "close"} within 30 seconds`);
}

let manual: ReturnType<typeof Bun.spawn> | undefined;
try {
  console.log(run([...vm, "start", "--docker-only", "--no-activate", "--cpu", "4", "--memory", "8"], undefined, 2_400_000));
  assert(!existsSync(join(work, "kubeconfig")));
  const token = crypto.randomUUID();
  // Occupy one port until the supervisor observes the conflict. The other
  // publication and the shared Docker connection must keep working.
  const busy = Bun.listen({ hostname: "127.0.0.1", port: 4601, socket: { data(s) { s.end(); } } });
  try {
    run([...docker, "run", "-d", "--rm", "--name", "port-probe", "-p", "127.0.0.1:4600:8080",
      "-p", "127.0.0.1:4601:8080", "busybox:1.37.0-musl", "sh", "-ec",
      `echo ${token} > /tmp/index.html && exec httpd -f -p 8080 -h /tmp`]);
    manual = Bun.spawn([...vm, "forward", "4600", "14600"], { env, detached: true, stdout: "inherit", stderr: "inherit" });
    for (const port of [4600, 14600]) await waitFor(port, new RegExp(token));
    const deadline = Date.now() + 15_000;
    while (!readFileSync(join(work, "supervisor.log"), "utf8").includes("Could not forward docker:4601")) {
      assert(Date.now() < deadline, "Supervisor did not report the occupied Mac port");
      await Bun.sleep(250);
    }
    run([...docker, "version"]);
  } finally {
    busy.stop(true);
  }
  await waitFor(4601, new RegExp(token));
  run([...docker, "stop", "port-probe"]);
  for (const port of [4600, 4601]) await waitFor(port, null);
  console.log("PASS  Docker-only HTTP on both publications, manual remap and automatic removal");

  if (source) {
    const image = "hemvm-studio:test";
    const hasBuildx = Bun.spawnSync(["docker", "buildx", "version"], { env, stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    run(
      hasBuildx
        ? [...docker, "buildx", "build", "--load", "-t", image, source]
        : [...docker, "build", "-t", image, source],
      undefined,
      3_600_000,
    );
    assert.equal(run([...docker, "image", "inspect", "--format", "{{.Architecture}}", image]), "arm64");
    // Lovablood's exceptions apply only to this disposable workload. No host
    // mounts, API keys, Docker socket, or privileged container.
    const security = ["--security-opt", "seccomp=unconfined", "--security-opt", "systempaths=unconfined"];
    run([...docker, "run", "--rm", "--network", "none", ...security, "--entrypoint", "bwrap", image,
      "--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/", "--proc", "/proc",
      "--dev", "/dev", "--tmpfs", "/tmp", "prlimit", "--cpu=2", "--core=0", "true"]);
    console.log("PASS  ARM64 image and nested bubblewrap with prlimit");
    run([...docker, "run", "-d", "--rm", "--init", "--name", "studio", ...security,
      "-p", "127.0.0.1:4600:4600", "-p", "127.0.0.1:4601:4601", "-e", "LOVABLOOD_TRIAL_PORT=4601",
      "-v", "studio:/home/lovablood", image]);
    await waitFor(4600, /lovablood/i);
    const exec = [...docker, "exec", "-i", "studio", "/opt/lovablood/dist/lovablood"];
    console.log(run([...exec, "doctor"]));
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "hemvm", version: "1" } } });
    const response = JSON.parse(run([...exec, "mcp"], init + "\n").split("\n")[0]);
    assert(response.id === 1 && response.result?.serverInfo);
    console.log("PASS  Studio HTTP, doctor and MCP initialize");
  } else {
    console.log("SKIP  Supply a reviewed Lovablood checkout to test the actual image and sandbox");
  }
} finally {
  try {
    try {
      if (manual) {
        // The CLI and its foreground ssh child share this dedicated group.
        if (manual.exitCode === null && manual.signalCode === null) {
          try { process.kill(-manual.pid, "SIGTERM"); }
          catch (error: any) { if (error.code !== "ESRCH") throw error; }
        }
        await Promise.race([manual.exited, Bun.sleep(5000)]);
        assert(manual.exitCode !== null || manual.signalCode !== null, "Manual tunnel did not exit");
        await waitFor(14600, null);
      }
    } finally {
      if (existsSync(join(work, "supervisor.pid"))) run([...vm, "stop"]);
    }
    rmSync(home, { recursive: true, force: true });
  } catch (error) {
    console.error("Cleanup failed. Retained test home", home);
    throw error;
  }
}
