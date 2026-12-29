import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const cli = join(root, "bin/hemvm");

test("start, start -k, cluster connect, stop and delete manage Docker and kubectl contexts", () => {
  const home = mkdtempSync(join(tmpdir(), "hemvm-ctx-"));
  const bin = join(home, "bin");
  const vmDir = join(home, ".hemlin-lima-hemlin/hemlin");
  const kubeDir = join(home, ".kube");
  mkdirSync(bin, { recursive: true });
  mkdirSync(vmDir, { recursive: true });
  mkdirSync(kubeDir, { recursive: true });

  try {
    copyFileSync(join(root, "vm/lima.yaml"), join(vmDir, "lima.yaml"));
    // Stateful mock docker & kubectl tracking active context and registered contexts.
    const dockerActive = join(home, "docker.active");
    const dockerList = join(home, "docker.list");
    const kubeActive = join(home, "kube.active");
    const kubeDeleted = join(home, "kube.deleted");
    writeFileSync(dockerActive, "colima\n");
    writeFileSync(dockerList, "default\ncolima\n");
    writeFileSync(kubeActive, "colima\n");
    writeFileSync(join(kubeDir, "config"), "apiVersion: v1\nkind: Config\ncurrent-context: colima\n");

    const bloodDir = join(home, "blood-toolchain");
    mkdirSync(join(bloodDir, "std-store"), { recursive: true });
    mkdirSync(join(bloodDir, "share"), { recursive: true });
    writeFileSync(join(bloodDir, "blood"), "x");
    writeFileSync(join(bloodDir, "std-store/sysroot.k2"), "x");
    mkdirSync(join(home, "checkout/nasd"), { recursive: true });
    mkdirSync(join(home, "checkout/vm"), { recursive: true });
    mkdirSync(join(home, "checkout/web"), { recursive: true });
    mkdirSync(join(home, "checkout/bin"), { recursive: true });
    for (const f of ["main.blood", "sysfs.blood", "package.blood", "package.lock", "hemlin_host.c"]) {
      writeFileSync(join(home, "checkout/nasd", f), "x");
    }
    writeFileSync(join(home, "checkout/vm/hemlin-nasd.service"), "x");
    writeFileSync(join(home, "checkout/web/index.html"), "x");

    const mk = (name: string, body: string) => {
      const p = join(bin, name);
      writeFileSync(p, "#!/bin/bash\nset -eu\n" + body);
      chmodSync(p, 0o755);
    };

    mk("file", `echo "mock: ELF 64-bit LSB executable, ARM aarch64"`);

    mk("limactl", `
      case "$*" in
        "validate "*) exit 0 ;;
        "list --format {{.Status}} hemlin") echo "$MOCK_STATUS" ;;
        "stop hemlin"|"delete -y hemlin") exit 0 ;;
        "shell --workdir=/ hemlin docker --host unix:///var/run/docker.sock info --format {{.ID}}") echo "eng-1" ;;
        "shell --workdir=/ hemlin ip -4 -o addr show dev eth0 scope global") echo "2: eth0    inet 192.168.5.15/24 scope global eth0" ;;
        "shell --workdir=/ hemlin sudo -n cat /etc/rancher/k3s/k3s.yaml")
          printf 'apiVersion: v1\\nclusters:\\n- cluster:\\n    server: https://127.0.0.1:6443\\n  name: default\\ncontexts:\\n- context:\\n    cluster: default\\n    user: default\\n  name: default\\ncurrent-context: default\\nkind: Config\\nusers:\\n- name: default\\n  user:\\n    token: x\\n' ;;
        *) cat >/dev/null 2>&1 || true; exit 0 ;;
      esac
    `);
    mk("ssh", `exit 0`);
    mk("tar", `cat >/dev/null || true`);
    mk("curl", `
      if [[ "\${NO_PORTAL:-}" == 1 && "$*" == *18199/* ]]; then exit 7; fi
      case "$*" in
        *_ping*) echo "OK" ;;
        */api/health*) echo '{"ok":true,"name":"hemlin"}' ;;
        */api/inventory*) echo '{"devices":[{"name":"vda","size":4096,"type":"disk","mountpoint":"","tran":"","model":"","parent":"","read_only":false}]}' ;;
        */api/jobs*) echo '{"state":"done"}' ;;
        *18199/*) echo '<title>Hemlin — Blood NAS</title>' ;;
      esac
    `);
    mk("docker", `
      case "$*" in
        "context show") cat "${dockerActive}" ;;
        "context ls --format {{.Name}}") cat "${dockerList}" ;;
        "context create hemlin --docker host="*)
          grep -qx hemlin "${dockerList}" || echo hemlin >> "${dockerList}" ;;
        "context use "*)
          target="\${@: -1}"
          grep -qx "$target" "${dockerList}" || exit 1
          echo "$target" > "${dockerActive}" ;;
        "context rm -f "*)
          target="\${@: -1}"
          grep -vx "$target" "${dockerList}" > "${dockerList}.tmp" && mv "${dockerList}.tmp" "${dockerList}" ;;
        "--context hemlin context inspect hemlin --format {{.Endpoints.docker.Host}}")
          echo "unix://${vmDir}/sock/docker.sock" ;;
        "--context hemlin info --format {{.ID}}") echo "eng-1" ;;
        "--context hemlin version --format "*) echo "Hemlin Docker 29.10.2 (linux/aarch64)" ;;
        *) cat >/dev/null 2>&1 || true; exit 0 ;;
      esac
    `);
    mk("kubectl", `
      case "$*" in
        "config current-context") cat "${kubeActive}" ;;
        "config view --raw")
          printf 'apiVersion: v1\\nkind: Config\\ncurrent-context: hemlin\\n' ;;
        "config use-context "*)
          echo "\${@: -1}" > "${kubeActive}" ;;
        "config unset current-context")
          : > "${kubeActive}" ;;
        "config delete-"*)
          echo "$*" >> "${kubeDeleted}" ;;
        *) cat >/dev/null 2>&1 || true; exit 0 ;;
      esac
    `);

    const env = (status = "Running") => ({
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      LIMA_HOME: join(home, ".hemlin-lima-hemlin"),
      HEMVM_INSTANCE: "hemlin",
      HEMVM_CHECKOUT: join(home, "checkout"),
      BLOOD_DIR: bloodDir,
      MOCK_STATUS: status,
    });
    const run = (args: string[], status = "Running") =>
      Bun.spawnSync([cli, ...args], { cwd: home, env: env(status) });
    // Exercise an installed binary outside the checkout, without a
    // compiler, NAS sources or a portal listening on the guest.
    const installed = join(bin, "hemvm");
    copyFileSync(cli, installed);
    const standalone = Bun.spawnSync([installed, "start", "-k", "--no-activate"], {
      cwd: home,
      env: { ...env(), HEMVM_CHECKOUT: "", BLOOD_DIR: "", NO_PORTAL: "1" },
      timeout: 15000,
    });
    expect(standalone.exitCode, standalone.stderr.toString()).toBe(0);
    expect(standalone.stdout.toString()).toContain("KUBECONFIG=");
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");
    const menu = (input: string, ...flags: string[]) =>
      Bun.spawnSync([cli, "interactive", ...flags], {
        cwd: home, env: env(), stdin: Buffer.from(input), timeout: 15000,
      });

    const preview = menu("bad command\n10\nreset other\ncluster delete\nno\n11\n", "-p", "dev");
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout.toString()).toContain("hemvm [dev]");
    expect(preview.stdout.toString()).toContain("Unknown command");
    expect(preview.stdout.toString().match(/Cancelled/g)).toHaveLength(2);
    expect(preview.stdout.toString()).toContain("delete dev");
    expect(preview.stderr.toString()).toBe("");
    expect(menu("q\n", "--disk").exitCode).toBe(2);
    expect(menu("q\n", "-p", "../bad").exitCode).toBe(2);
    expect(menu("x".repeat(257) + "\n").exitCode).toBe(2);

    // 1. start --no-activate creates Docker context but keeps colima active
    let r = run(["start", "--no-activate"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerList, "utf8")).toContain("hemlin");
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");

    // 2. start -k brings up k3s and switches BOTH Docker and kubectl contexts to hemlin
    r = run(["start", "-k"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("hemlin");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("hemlin");
    expect(readFileSync(join(vmDir, "prev-docker-context"), "utf8").trim()).toBe("colima");
    expect(readFileSync(join(vmDir, "prev-kube-context"), "utf8").trim()).toBe("colima");

    // 3. stop restores BOTH contexts back to colima
    r = run(["stop"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");
    expect(existsSync(join(vmDir, "prev-docker-context"))).toBeFalse();
    expect(existsSync(join(vmDir, "prev-kube-context"))).toBeFalse();

    const session = menu("1\n4\ncluster status\n9\n8\nq\n", "--no-activate");
    expect(session.exitCode).toBe(0);
    expect(session.stderr.toString()).toBe("");
    expect(session.stdout.toString()).toContain("KUBECONFIG=");
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");

    const remove = menu("11\ndelete hemlin\nquit\n");
    expect(remove.exitCode).toBe(0);
    expect(remove.stderr.toString()).toBe("");
    expect(readFileSync(kubeDeleted, "utf8")).toContain("delete-context hemlin");
    writeFileSync(kubeDeleted, "");

    // 4. cluster connect --no-activate merges without switching active kubectl context
    r = run(["cluster", "connect", "--no-activate"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");

    // 5. start (with staged kubeconfig already present) activates BOTH contexts again
    r = run(["start"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("hemlin");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("hemlin");

    // 6. delete restores colima, removes hemlin Docker context and unregisters kubeconfig
    r = run(["delete", "hemlin"], "Stopped");
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(dockerList, "utf8")).not.toContain("hemlin");
    const del = readFileSync(kubeDeleted, "utf8");
    expect(del).toContain("delete-context hemlin");
    expect(del).toContain("delete-cluster hemlin");
    expect(del).toContain("delete-user hemlin");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
