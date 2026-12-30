import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = process.env.HEMVM_TEST_CLI || resolve(import.meta.dir, "../bin/hemvm");

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "hemvm-interactive-")));
  const work = join(home, ".hemvm/test");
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

test("project sharing rejects unsafe paths, unexpected modes, running VMs and unsupported images", () => {
  const f = fixture();
  try {
    const env: NodeJS.ProcessEnv = f.env;
    for (const path of ["/", f.home, "relative", join(f.home, "docker")]) {
      env.HEMVM_PROJECT = path;
      expect(f.run(["start"]).text).toContain("absolute project directory");
    }
    env.HEMVM_PROJECT = join(f.home, "a project");
    mkdirSync(env.HEMVM_PROJECT);
    env.HEMVM_PROJECT_MODE = "write";
    expect(f.run(["start"]).text).toContain("ro or rw");
    expect(existsSync(join(f.work, "state.ext4"))).toBeFalse();
    delete env.HEMVM_PROJECT_MODE;
    f.enroll();
    expect(f.run(["start"]).text).toContain("Stop the VM");
    rmSync(join(f.work, "supervisor.pid"));
    f.mock("debugfs", "echo old-guest");
    expect(f.run(["start"]).text).toContain("lacks project sharing support");
  } finally { f.clean(); }
});

test("clone refuses running profiles, existing destinations and unsafe names", () => {
  const f = fixture();
  try {
    f.enroll();
    for (const name of ["../other", "test", "new/profile"]) expect(f.run(["clone", name]).code).toBe(2);
    expect(f.run(["clone", "new"]).text).toContain("stopped");
    mkdirSync(join(f.home, ".hemvm/new"));
    expect(f.run(["clone", "new"]).text).toContain("unused destination");
    expect(existsSync(join(f.home, ".hemvm/new/state.ext4"))).toBeFalse();
  } finally { f.clean(); }
});

test("cluster maintenance requires a stopped, booted profile and a matching confirmation", () => {
  const f = fixture();
  try {
    expect(f.run(["start", "-k", "--docker-only"]).code).toBe(2);
    expect(f.run(["stop", "--docker-only"]).code).toBe(2);
    for (const action of ["reset", "delete"]) {
      expect(f.run(["cluster", action]).code).toBe(1);
      expect(f.run(["cluster", action, "other"]).code).toBe(2);
      expect(f.run(["cluster", action, "test"]).text).toContain("booted successfully");
    }
    f.enroll();
    for (const args of [["start", "--docker-only"], ["cluster", "reset", "test"], ["cluster", "delete", "test"]])
      expect(f.run(args).text).toContain("Stop the VM");
    expect(readFileSync(join(f.work, "state.ext4"), "utf8")).toBe("2\n");
  } finally { f.clean(); }
});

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
    expect(text).toContain("4 vCPU · 8 GiB RAM · 40 GiB disk · Rosetta off");
    expect(text).toContain("sparse disk");
    expect(text).toContain("fixed at boot");
    expect(text).toContain("share Mac cores");
    expect(existsSync(join(f.work, "resources"))).toBeFalse();
  } finally { proc.terminal!.close(); f.clean(); }
});

async function menu(f: ReturnType<typeof fixture>, steps: [string, string][]) {
  let transcript = "", offset = 0;
  const proc = Bun.spawn([cli, "-p", "test", "i"], { env: f.env,
    terminal: { cols: 80, rows: 24, data(terminal, bytes) {
      transcript += Buffer.from(bytes).toString();
      if (steps.length && transcript.slice(offset).includes(steps[0][0])) {
        offset = transcript.length;
        terminal.write(steps.shift()![1]);
      }
    } },
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), 4000);
  try {
    expect(await proc.exited, transcript).toBe(0);
    expect(steps, transcript).toHaveLength(0);
    return transcript;
  } finally { clearTimeout(timer); proc.terminal!.close(); }
}

test("opening menu without -p auto-selects an existing VM and shows QEMU start hint", async () => {
  const f = fixture();
  try {
    const qdir = join(f.home, ".hemvm/my-nas");
    mkdirSync(qdir, { recursive: true, mode: 0o700 });
    writeFileSync(join(qdir, "backend"), "qemu-x86_64\n");
    writeFileSync(join(qdir, "vm.meta"), "2 4 20 hemlin-x86_64\n");
    // Remove default fixture dir "test" so my-nas is the only VM.
    rmSync(f.work, { recursive: true, force: true });
    let transcript = "";
    const proc = Bun.spawn([cli, "i"], {
      env: f.env,
      terminal: {
        cols: 80,
        rows: 24,
        data(terminal, bytes) {
          transcript += Buffer.from(bytes).toString();
          if (transcript.includes("Selected: my-nas")) terminal.write("q");
        },
      },
    });
    const timer = setTimeout(() => proc.kill("SIGKILL"), 4000);
    try {
      expect(await proc.exited, transcript).toBe(0);
      expect(transcript).toContain("HemVM · my-nas");
      expect(transcript).toContain("Boot headless with browser portal & SSH");
    } finally {
      clearTimeout(timer);
      proc.terminal!.close();
    }
  } finally { f.clean(); }
});

test("create a separate profile, retry a duplicate name, then switch back", async () => {
  const f = fixture();
  try {
    f.enroll();
    const text = await menu(f, [
      ["Selected: test", "n\r"],
      ["VM name", "../oops\ntest\nsecond\n"],
      ["Choose VM template", "\r"],
      ["Include the web portal?", "y\n\n6\n8\noff\nn\ny\n"],
      ["Press any key", "\r"], ["HemVM · second", "s\r"],
      ["Switch VM", "\r"], ["HemVM · test", "q"],
    ]);
    expect(text).toContain("Name in use");
    expect(text).toContain("50 GiB disk");
    expect(text).not.toContain("quick -k");
    expect(readFileSync(join(f.home, ".hemvm/second/resources"), "utf8")).toBe("6 8 50 arm64 no reference\n");
    expect(existsSync(join(f.work, "resources"))).toBeFalse();
    expect(readFileSync(join(f.work, "state.ext4"), "utf8")).toBe("2\n");
  } finally { f.clean(); }
});

test("uppercase VM names work and template picker supports arrow keys and 1-3 shortcuts", async () => {
  const f = fixture();
  try {
    f.enroll();
    const text = await menu(f, [
      ["Selected: test", "n\r"],
      ["VM name", "hemlinNas\n"],
      ["Choose VM template", "\x1b[B\r"],
      ["System disk limit", "q\n"],
      ["Press any key", "\r"],
      ["HemVM · test", "n\r"],
      ["VM name", "OtherVM\n"],
      ["Choose VM template", "2"],
      ["System disk limit", "q\n"],
      ["Press any key", "q"],
    ]);
    expect(text).toContain("Create x86_64 VM · hemlinNas");
    expect(text).toContain("Create x86_64 VM · OtherVM");
  } finally { f.clean(); }
});

test("docker-dev template creates a 4 vCPU, 2-8 GiB ballooning Docker-only profile", async () => {
  const f = fixture();
  try {
    f.enroll();
    const text = await menu(f, [
      ["Selected: test", "n\r"],
      ["VM name", "workstation\n"],
      ["Choose VM template", "4"],
      ["Disk limit", "\n\n\n\ny\n"],
      ["Press any key", "q"],
    ]);
    expect(text).toContain("Docker-only");
    expect(text).toContain("4 vCPU · 2–8 GiB RAM · 50 GiB disk");
    expect(readFileSync(join(f.home, ".hemvm/workstation/resources"), "utf8")).toBe("4 8 50 auto no runtime 2\n");
  } finally { f.clean(); }
});

test("a template prefills settings and permits a new capacity without copying state", async () => {
  const f = fixture();
  try {
    f.enroll();
    rmSync(join(f.work, "supervisor.pid"));
    const original = "5 9 32 arm64 yes reference\n";
    writeFileSync(join(f.work, "preset"), "reference\n");
    writeFileSync(join(f.work, "resources"), original);
    writeFileSync(join(f.work, "client"), "fixture");
    const text = await menu(f, [
      ["Selected: test", "t\r"],
      ["VM name", "from-test\n"], ["Using settings from test", "\n100\n\n\n\n\ny\n"],
      ["Press any key", "q"],
    ]);
    expect(text).toContain("5 vCPU · 9 GiB RAM · 100 GiB disk");
    const dest = join(f.home, ".hemvm/from-test");
    expect(readFileSync(join(dest, "resources"), "utf8")).toBe("5 9 100 arm64 yes reference\n");
    expect(readFileSync(join(f.work, "resources"), "utf8")).toBe(original);
    for (const file of ["client", "state.ext4", "config", "schema"])
      expect(existsSync(join(dest, file))).toBeFalse();
  } finally { f.clean(); }
});

test("stopped profiles explain disk reuse and cancelling a new profile keeps the selection", async () => {
  const f = fixture();
  try {
    f.enroll();
    rmSync(join(f.work, "supervisor.pid"));
    truncateSync(join(f.work, "state.ext4"), 32 * 2 ** 30);
    const text = await menu(f, [
      ["Selected: test", "\r"], ["Virtual CPUs", "q\n"],
      ["Press any key", "\r"], ["HemVM · test", "n\r"],
      ["VM name", "second\n"], ["Choose VM template", "\r"],
      ["Include the web portal?", "no\n"], ["Disk limit", "q\n"],
      ["Press any key", "\r"], ["HemVM · test", "q"],
    ]);
    expect(text).toContain("32 GiB disk");
    expect(text).toContain("hemvm -p");
    expect(existsSync(join(f.home, ".hemvm/second"))).toBeFalse();
    expect(existsSync(join(f.work, "resources"))).toBeFalse();
  } finally { f.clean(); }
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

test("resource flags default to 50 GiB and never resize an existing disk", () => {
  const f = fixture();
  try {
    expect(f.run(["start", "--cpu", "3"]).code).toBe(1);
    const settings = join(f.work, "resources");
    expect(readFileSync(settings, "utf8")).toBe("3 4 50 auto no runtime\n");
    f.enroll();
    writeFileSync(settings, "3 4 32 auto no runtime\n");
    expect(f.run(["start", "--disk", "90"]).text).toContain("Keeping the existing 32 GiB disk");
    expect(readFileSync(settings, "utf8")).toBe("3 4 32 auto no runtime\n");
  } finally { f.clean(); }
});

test("memory-min flag persists balloon floor, clears with zero, and rejects invalid bounds", () => {
  const f = fixture();
  try {
    expect(f.run(["start", "--memory", "8", "--memory-min", "2"]).code).toBe(1);
    const settings = join(f.work, "resources");
    expect(readFileSync(settings, "utf8")).toBe("2 8 50 auto no runtime 2\n");
    const bad = f.run(["start", "--memory", "4", "--memory-min", "4"]);
    expect(bad.code).toBe(1);
    expect(bad.text).toContain("--memory-min");
    expect(readFileSync(settings, "utf8")).toBe("2 8 50 auto no runtime 2\n");
    expect(f.run(["start", "--memory-min", "0"]).code).toBe(1);
    expect(readFileSync(settings, "utf8")).toBe("2 8 50 auto no runtime\n");
  } finally { f.clean(); }
});

test("arrow keys in one read stay on the chosen tab", async () => {
  const f = fixture();
  try {
    const text = await menu(f, [
      ["Selected: test", "\x1b[C\x1b[B"],
      ["Boot VM and wait for k3s Ready", "\x1b[D\x1b[B\x1b[B\x1b[B"],
      ["Cut power immediately", "\r"], ["force test", "no\r"],
      ["Cancelled.", "q"],
    ]);
    expect(text).toContain("Boot VM and wait for k3s Ready");
    expect(existsSync(join(f.home, "signals"))).toBeFalse();
  } finally { f.clean(); }
});

test("starting from Kubernetes offers disk setup before creating a profile", async () => {
  for (const command of ["cluster up", "cluster connect", "4"]) {
    const f = fixture();
    try {
      const text = await menu(f, [
        ["Selected: test", command + "\r"],
        ["Include the web portal?", "\n100\n\n\n\n"],
        ["Create and start?", "n\n"],
        ["Press any key", "q"],
      ]);
      expect(text).toContain("100 GiB disk");
      expect(text).toContain("Docker and kubectl will use this VM");
      expect(text).not.toContain("Connect kubectl?");
      expect(existsSync(join(f.work, "resources"))).toBeFalse();
    } finally { f.clean(); }
  }
});

test("small terminals still offer disk setup and q leaves no settings", async () => {
  const f = fixture();
  let text = "";
  const proc = Bun.spawn([cli, "-p", "test", "start"], { env: f.env,
    terminal: { cols: 50, rows: 12, data(_, bytes) { text += Buffer.from(bytes).toString(); } } });
  try {
    proc.terminal!.write("\nq\n");
    expect(await proc.exited).toBe(0);
    expect(text).toContain("Disk limit");
    expect(existsSync(join(f.work, "resources"))).toBeFalse();
  } finally { proc.terminal!.close(); f.clean(); }
});
