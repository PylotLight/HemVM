import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = process.env.HEMVM_TEST_CLI || resolve(import.meta.dir, "../bin/hemvm");

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hemvm-interactive-")));
  const work = join(home, ".hemlin-vm/test");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const env = { HOME: home, PATH: home + ":/usr/bin:/bin", WORK: work,
    TERM: "xterm-256color", HEMVM_VM_LAUNCHER: join(home, "hemvm-vm") };
  function mock(name: string, script: string) {
    writeFileSync(join(home, name), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
  }
  // No signals, virtualization, downloads or real context changes.
  mock("kill", 'if [ "$1" = -0 ]; then test -e "$WORK/supervisor.pid"; exit $?; fi\necho "$@" >> "$HOME/signals"\nrm "$WORK/supervisor.pid"');
  mock("ps", 'case "$3" in 99999991) echo "hemvm native _supervise $WORK";; 99999992) echo " 99999991 $HOME/hemvm-vm $WORK/Image $WORK/rootfs.ext2 $WORK/state.ext4 bootstrap pins";; esac');
  mock("pgrep", "echo 99999992");
  mock("hemvm-vm", "exit 1");
  mock("docker", "echo default");
  mock("curl", "exit 1");
  function run(args: string[], input = "") {
    const result = Bun.spawnSync([cli, "-p", "test", ...args], { env, stdin: Buffer.from(input) });
    return { code: result.exitCode, text: result.stdout.toString() + result.stderr.toString() };
  }
  function enroll() {
    for (const name of ["schema", "lock", "state.ext4", "Image", "rootfs.ext2", "guest-ip"])
      writeFileSync(join(work, name), "2\n");
    writeFileSync(join(work, "supervisor.pid"), "99999991\n");
  }
  return { home, work, env, mock, run, enroll, clean: () => rmSync(home, { recursive: true, force: true }) };
}

test("graceful and force stop target only the verified supervisor or launcher", () => {
  const f = fixture();
  try {
    for (const flag of ["", "-f", "--force"]) {
      f.enroll();
      const r = f.run(flag ? ["stop", flag] : ["stop"]);
      expect(r.text).toContain("Stopping test");
      expect(r.text).toContain("VM stopped");
      expect(r.code).toBe(0);
      expect(existsSync(join(f.work, "guest-ip"))).toBeFalse();
    }
    expect(readFileSync(join(f.home, "signals"), "utf8")).toBe("-TERM 99999991\n-KILL 99999992\n-KILL 99999992\n");
    expect(f.run(["start", "-f"]).code).toBe(2);
  } finally { f.clean(); }
});

test("menu requires explicit confirmation, stale PIDs and unrelated children are refused", () => {
  const f = fixture();
  try {
    f.enroll();
    expect(f.run(["i"], "f\nforce other\nq\n").text).toContain("force test");
    f.mock("pgrep", "echo 99999993");
    expect(f.run(["stop", "-f"]).code).toBe(1);
    f.mock("ps", "echo unrelated");
    expect(f.run(["stop"]).code).toBe(1);
    expect(existsSync(join(f.home, "signals"))).toBeFalse();
  } finally { f.clean(); }
});

test("terminal setup validates sizes and cancels before creating a disk", async () => {
  const f = fixture();
  let text = "";
  const proc = Bun.spawn([cli, "-p", "test", "start"], { env: f.env,
    terminal: { cols: 90, rows: 25, data(_, bytes) { text += Buffer.from(bytes).toString(); } } });
  try {
    proc.terminal!.write("runtime\n7\n40\n4\n8\narm64\nno\nno\n");
    expect(await proc.exited).toBe(0);
    expect(text).toContain("Invalid setting");
    expect(text).toContain("4 CPUs · 8 GiB RAM · 40 GiB disk · arm64");
    expect(existsSync(join(f.work, "resources"))).toBeFalse();
  } finally { proc.terminal!.close(); f.clean(); }
});

test("accepted settings persist if the first download fails", async () => {
  const f = fixture();
  const proc = Bun.spawn([cli, "-p", "test", "start"], { env: f.env,
    terminal: { cols: 90, rows: 25, data() {} } });
  try {
    proc.terminal!.write("reference\n64\n6\n12\nrosetta\nyes\nyes\n");
    expect(await proc.exited).toBe(1);
    expect(readFileSync(join(f.work, "resources"), "utf8")).toBe("6 12 64 rosetta yes reference\n");
    expect(existsSync(join(f.work, "state.ext4"))).toBeFalse();
  } finally { proc.terminal!.close(); f.clean(); }
});
