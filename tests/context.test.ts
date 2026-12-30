import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const cli = join(root, "bin/hemvm");

// The native VZ flow replaced Lima in 0.5.0: the supervisor is a detached
// `hemvm native _supervise` child, readiness is a docker socket ping plus a
// staged kubeconfig, and guest access is key-only SSH. The fixture fakes a
// running supervisor (PID file + kill/ps mocks) so the assertions below
// cover context registration and restoration, not virtualization.
test("start, start -k, cluster connect, stop and delete manage Docker and kubectl contexts", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hemvm-ctx-")));
  const bin = join(home, "bin");
  const vmDir = join(home, ".hemvm/hemlin");
  const kubeDir = join(home, ".kube");
  mkdirSync(bin, { recursive: true });
  mkdirSync(vmDir, { recursive: true, mode: 0o700 });
  mkdirSync(kubeDir, { recursive: true });

  try {
    // Stateful mock docker & kubectl tracking active context and registered contexts.
    const dockerActive = join(home, "docker.active");
    const dockerList = join(home, "docker.list");
    const kubeActive = join(home, "kube.active");
    const kubeDeleted = join(home, "kube.deleted");
    writeFileSync(dockerActive, "colima\n");
    writeFileSync(dockerList, "default\ncolima\n");
    writeFileSync(kubeActive, "colima\n");
    writeFileSync(join(kubeDir, "config"), "apiVersion: v1\nkind: Config\ncurrent-context: colima\n");

    const mk = (name: string, body: string) => {
      const p = join(bin, name);
      writeFileSync(p, "#!/bin/bash\nset -eu\n" + body);
      chmodSync(p, 0o755);
    };

    mk("kill", `
      if [ "$1" = -0 ]; then test -e "$WORK/supervisor.pid"; exit $?; fi
      rm -f "$WORK/supervisor.pid"
    `);
    mk("ps", `
      case "$*" in
        *" -p 99999991 "*) echo "$HEMVM_BIN native _supervise $WORK" ;;
      esac
    `);
    mk("file", `echo "mock: ELF 64-bit LSB executable, ARM aarch64"`);
    mk("tar", `cat >/dev/null || true`);
    mk("curl", `
      case "$*" in
        *_ping*) echo "OK" ;;
      esac
    `);
    mk("ssh", `
      case "$*" in
        *-NT*) echo "$*"; exit 0 ;;
      esac
      echo "guest ready"; read -r command; echo "logout: $command"
    `);
    mk("docker", `
      case "$*" in
        "context show") cat "${dockerActive}" ;;
        "context ls --format {{.Name}}") cat "${dockerList}" ;;
        "context inspect hemlin") grep -qx hemlin "${dockerList}" ;;
        "context create hemlin --docker host="*)
          grep -qx hemlin "${dockerList}" || echo hemlin >> "${dockerList}" ;;
        "context update hemlin --docker host="*)
          grep -qx hemlin "${dockerList}" ;;
        "context use "*)
          target="\${@: -1}"
          grep -qx "$target" "${dockerList}" || exit 1
          echo "$target" > "${dockerActive}" ;;
        "context rm -f "*)
          target="\${@: -1}"
          grep -vx "$target" "${dockerList}" > "${dockerList}.tmp" && mv "${dockerList}.tmp" "${dockerList}" ;;
        *) cat >/dev/null 2>&1 || true ;;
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
        *) cat >/dev/null 2>&1 || true ;;
      esac
    `);

    // The instance is enrolled; running() fakes the supervisor child.
    for (const name of ["schema", "state.ext4", "Image", "rootfs.ext2"])
      writeFileSync(join(vmDir, name), "2\n");
    writeFileSync(join(vmDir, "preset"), "runtime\n");
    // A second enrolled instance keeps the port allocation deterministic:
    // dev claims 56443/58081 so hemlin keeps the runtime defaults.
    const devDir = join(home, ".hemvm/dev");
    mkdirSync(devDir, { recursive: true, mode: 0o700 });
    for (const name of ["schema", "state.ext4", "Image", "rootfs.ext2"])
      writeFileSync(join(devDir, name), "2\n");
    writeFileSync(join(devDir, "preset"), "runtime\n");
    writeFileSync(join(devDir, "config"), "api=56443\nlb=58081\n");
    const running = () => {
      writeFileSync(join(vmDir, "supervisor.pid"), "99999991\n");
      writeFileSync(join(vmDir, "guest-ip"), "192.168.5.15\n");
      writeFileSync(join(vmDir, "docker.sock"), "");
      writeFileSync(join(vmDir, "kubeconfig"),
        "apiVersion: v1\nkind: Config\nclusters:\n- cluster:\n    server: https://127.0.0.1:36443\n  name: default\ncontexts:\n- context:\n    cluster: default\n    user: default\n  name: default\ncurrent-context: default\nkind: Config\nusers:\n- name: default\n  user:\n    token: x\n");
    };
    running();

    const env = {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      WORK: vmDir,
      HEMVM_BIN: cli,
      HEMVM_INSTANCE: "hemlin",
      HEMVM_CHECKOUT: join(home, "checkout"),
      MOCK_STATUS: "Running",
    };
    const run = (args: string[]) =>
      Bun.spawnSync([cli, ...args], { cwd: home, env: env as Record<string, string> });
    for (const [args, spec] of [
      [["forward", "4600"], "4600:127.0.0.1:4600"],
      [["forward", "80", "14600"], "14600:127.0.0.1:80"],
      [["cluster", "forward", "4601", "14601"], "14601:192.168.5.15:4601"],
    ] as const) {
      const result = run([...args]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain(`-NT -L 127.0.0.1:${spec} probe@192.168.5.15`);
      expect(result.stdout.toString()).toContain("StrictHostKeyChecking=yes");
    }
    for (const args of [[], ["0"], ["80"], ["04600"], ["65536"], ["4600", "1023"],
                        ["4600", "04600"], ["4600", "65536"], ["4600", "4601", "4602"], ["1:2"]]) {
      expect(run(["forward", ...args]).exitCode).toBe(2);
    }
    // Exercise an installed binary outside the checkout, without a
    // compiler, NAS sources or a portal listening on the guest.
    const installed = join(bin, "hemvm");
    copyFileSync(cli, installed);
    const standalone = Bun.spawnSync([installed, "start", "-k", "--no-activate"], {
      cwd: home,
      env: { ...env, HEMVM_CHECKOUT: "", HEMVM_BIN: installed } as Record<string, string>,
      timeout: 15000,
    });
    expect(standalone.exitCode, standalone.stderr.toString()).toBe(0);
    expect(standalone.stdout.toString()).toContain("hemlin-runtime");
    expect(readFileSync(dockerList, "utf8")).toContain("hemlin");
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");
    expect(existsSync(join(vmDir, "prev-docker-context"))).toBeFalse();
    expect(existsSync(join(vmDir, "prev-kube-context"))).toBeFalse();

    const terminal = async (args: string[], steps: [string, string][]) => {
      let transcript = "";
      let offset = 0;
      const child = Bun.spawn([cli, ...args], {
        cwd: home, env: { ...env, TERM: "xterm-256color" } as Record<string, string>,
        terminal: { cols: 80, rows: 24, data(tty, bytes) {
          transcript += Buffer.from(bytes).toString();
          if (steps.length && transcript.slice(offset).includes(steps[0][0])) {
            offset = transcript.length;
            tty.write(steps.shift()![1]);
          }
        }},
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        expect(await child.exited, transcript).toBe(0);
        expect(steps, transcript).toHaveLength(0);
        return transcript;
      } finally {
        clearTimeout(timeout);
        child.terminal?.close();
      }
    };
    for (const verb of ["ssh", "shell"]) {
      expect(await terminal([verb], [["guest ready", "exit\r"]])).toContain("logout: exit");
    }

    const menu = (input: string, ...flags: string[]) =>
      Bun.spawnSync([cli, "interactive", ...flags], {
        cwd: home, env: env as Record<string, string>, stdin: Buffer.from(input), timeout: 15000,
      });

    const preview = menu("bad command\nf\nforce other\n12\nno\n10\ncluster delete\nq\n", "-p", "dev");
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout.toString()).toContain("hemvm [dev]");
    expect(preview.stdout.toString()).toContain("Unknown command");
    expect(preview.stdout.toString().match(/Cancelled/g)).toHaveLength(2);
    expect(preview.stderr.toString()).toContain("hemvm -p dev cluster reset dev");
    expect(preview.stderr.toString()).toContain("hemvm -p dev cluster delete dev");
    expect(preview.stderr.toString()).not.toContain("hemvm delete dev");
    expect(preview.stderr.toString()).toContain("cluster-reset failed (exit 1)");
    expect(preview.stderr.toString()).toContain("cluster-delete failed (exit 1)");
    expect(menu("q\n", "--disk").exitCode).toBe(2);
    expect(menu("q\n", "-p", "../bad").exitCode).toBe(2);
    expect(menu("x".repeat(257) + "\n").exitCode).toBe(2);

    const keys = await terminal(["-p", "dev", "i", "--no-activate"], [
      ["HemVM · dev", "\x1b[C"], ["Show nodes, pods & services", "\r"],
      ["Press any key", "\r"], ["no-activate", "12\r"],
      ["Delete VM instance", "\r"], ["delete dev", "no\r"],
      ["Cancelled.", "12\r"], ["Delete VM instance", "\r"],
      // Wait until menu_pause has enabled raw mode before sending a single key.
      ["delete dev", "delete dev\r"], ["Press any key for the menu", "q"],
    ]);
    expect(keys).toContain("no-activate");
    expect(keys).toContain("Cancelled.");
    expect(keys).toContain("Deleted HemVM instance dev");

    const session = menu("1\n4\ncluster status\n9\n8\nq\n", "--no-activate");
    expect(session.exitCode).toBe(0);
    expect(session.stderr.toString()).toBe("");
    expect(session.stdout.toString()).toContain("API 127.0.0.1:36443");
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("colima");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");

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

    // 4. cluster connect --no-activate merges without switching active kubectl context
    running();
    r = run(["cluster", "connect", "--no-activate"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("colima");
    rmSync(join(vmDir, "supervisor.pid"));

    // 5. start -k (with staged kubeconfig already present) activates BOTH contexts again
    running();
    r = run(["start", "-k"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(readFileSync(dockerActive, "utf8").trim()).toBe("hemlin");
    expect(readFileSync(kubeActive, "utf8").trim()).toBe("hemlin");

    // 6. delete restores colima, removes hemlin Docker context and unregisters kubeconfig
    r = run(["stop"]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    r = run(["delete", "hemlin"]);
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
}, 60_000);
