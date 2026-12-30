import { closeSync, constants, copyFileSync, existsSync, ftruncateSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";

export const DEFAULT_GHCR_ISO = "ghcr.io/pylotlight/hemlin-os-x86_64-installer:latest";
const GiB = 1024 ** 3;
const OVMF_VARS_BYTES = 540672;

const usage = `hemvm vm — create, pull and run generic x86_64 UEFI VMs from any Linux ISO

Usage:
  hemvm vm pull [REF] [--refresh]
  hemvm vm create NAME [--template hemlin-x86_64|custom-iso]
                  [--disk GIB] [--cpu N] [--memory GIB]
                  [--extra-disk sata|nvme|virtio:GIB]...
                  [--ghcr [REF] | --iso PATH | --image DIR]
                  [--firmware-code PATH] [--firmware-vars PATH]
                  [--smbios-product TEXT] [--system-serial TEXT]
  hemvm vm list
  hemvm vm info NAME
  hemvm vm delete NAME --yes
  hemvm vm attach NAME (--ghcr [REF] | --iso PATH)
  hemvm vm eject NAME
  hemvm vm disk list NAME
  hemvm vm disk add NAME --type sata|nvme|virtio --size GIB
  hemvm vm boot NAME [--iso [PATH]] [--ghcr [REF]] [--media usb|cd]
                [--headless | --window] [--ssh PORT | --no-ssh] [--portal-port PORT | --no-portal]
                [--online]
  hemvm vm key NAME
  hemvm vm forward NAME --guest-port PORT [--host-port PORT] [--ssh PORT]
  hemvm vm build [--out DIR] [--recipe PATH] [--verbose]

Examples:
  hemvm vm pull
  hemvm vm create hemlin-x64 --template hemlin-x86_64 --disk 20 --extra-disk sata:8
  hemvm vm create arch --iso ~/Downloads/arch.iso --disk 20 --cpu 4 --memory 4
  hemvm vm boot hemlin-x64 --iso --window --ssh 22220 --online
  hemvm vm eject hemlin-x64
  hemvm vm boot hemlin-x64 --window --ssh 22221
  hemvm vm forward hemlin-x64 --guest-port 8199

Defaults:
  pull:    ${DEFAULT_GHCR_ISO}
  create:  --disk 16 (GiB), --cpu 2, --memory 4 (GiB)
  boot:    headless by default (--window for optional VGA console window);
           auto-forwards portal (:8199) and SSH (:22) onto loopback;
           uses the attached ISO when set, or boots the installed disk
           (--media defaults to usb; use --media cd for optical boot)
  forward: --host-port defaults to --guest-port; --ssh uses the running VM port

Profiles live in ~/.hemvm/<NAME> alongside ARM64 VMs (override with HEMVM_VM_HOME).
Power off a VM before adding disks or changing its attached ISO.`;

export type VmConfig = {
  cpus: number;
  memoryGiB: number;
  diskGiB?: number;
  label?: string;
  isoPath?: string;
  isoRef?: string;
  smbiosProduct?: string;
  systemSerial?: string;
  verifiedBundle?: boolean;
  persistentVars?: boolean;
};

export type OciRef = {
  registry: string;
  repository: string;
  tag: string;
  canonical: string;
};

export function parseOciRef(raw: string): OciRef {
  const input = raw.trim();
  assert(input.length > 0 && !input.includes("..") && !/\s/.test(input), "Invalid OCI image reference: " + raw);
  const slash = input.indexOf("/");
  assert(slash > 0 && slash < input.length - 1, "OCI reference must include registry/repository: " + raw);
  const registry = input.slice(0, slash);
  assert(/^[a-z0-9.-]+(:\d+)?$/i.test(registry), "Invalid OCI registry: " + registry);
  const rest = input.slice(slash + 1);
  const colon = rest.lastIndexOf(":");
  const repository = (colon > 0 ? rest.slice(0, colon) : rest).toLowerCase();
  const tag = colon > 0 ? rest.slice(colon + 1) : "latest";
  assert(/^[a-z0-9._-]+(\/[a-z0-9._-]+)+$/.test(repository), "Invalid OCI repository: " + repository);
  assert(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(tag), "Invalid OCI tag: " + tag);
  return { registry: registry.toLowerCase(), repository, tag, canonical: `${registry.toLowerCase()}/${repository}:${tag}` };
}

export function vmRoot(): string {
  return resolve(process.env.HEMVM_VM_HOME || join(homedir(), ".hemvm"));
}

function isoCacheDir(root: string, ref: OciRef): string {
  const key = `${ref.registry}-${ref.repository}-${ref.tag}`.replaceAll("/", "-");
  return join(root, ".cache", "iso", key);
}

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, cmd + " failed " + (r.signal || r.status));
}

function integer(s: string, low: number, high: number) {
  assert(typeof s === "string" && /^[1-9]\d*$/.test(s) && +s >= low && +s <= high,
    `Expected integer ${low}..${high}`);
  return +s;
}

function safeValue(value: string, label: string) {
  assert(value.length > 0 && !value.includes(",") && !value.includes("\n") && !value.startsWith("-"),
    `Invalid ${label}`);
  return value;
}

function parseFlags(
  args: string[],
  allowed: string[],
  booleans: string[] = [],
  optional: string[] = [],
  repeatable: string[] = [],
) {
  const values: Record<string, string> = {};
  const multi: Record<string, string[]> = {};
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (booleans.includes(a)) {
      assert(!flags.has(a), "Duplicate flag: " + a);
      flags.add(a);
    } else if (repeatable.includes(a)) {
      assert(i + 1 < args.length, "Missing value for " + a);
      (multi[a] ||= []).push(args[++i]);
    } else if (optional.includes(a)) {
      assert(!flags.has(a), "Duplicate flag: " + a);
      flags.add(a);
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        values[a] = args[++i];
      }
    } else if (allowed.includes(a)) {
      assert(i + 1 < args.length, "Missing value for " + a);
      assert(!(a in values), "Duplicate flag: " + a);
      values[a] = args[++i];
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        const k = a.slice(0, eq);
        assert(allowed.includes(k) || optional.includes(k) || repeatable.includes(k), "Unknown flag: " + k);
        const v = a.slice(eq + 1);
        if (repeatable.includes(k)) {
          (multi[k] ||= []).push(v);
        } else {
          assert(!(k in values), "Duplicate flag: " + k);
          if (optional.includes(k)) flags.add(k);
          values[k] = v;
        }
      } else {
        throw new Error("Unknown flag: " + a + "\n\n" + usage);
      }
    } else {
      positionals.push(a);
    }
  }
  return { values, multi, flags, positionals };
}

function privateDir(dir: string) {
  const st = lstatSync(dir);
  assert(st.isDirectory() && st.uid === process.getuid!() && !(st.mode & 0o077),
    "Expected private directory " + dir);
}

function regular(path: string) {
  const st = lstatSync(path);
  assert(st.isFile() && st.nlink === 1 && st.uid === process.getuid!(), "Unsafe VM file " + path);
  return st;
}

export function sparse(path: string, size: string) {
  const bytes = integer(size, 2, 4096) * GiB;
  const fd = openSync(path, "wx", 0o600);
  try { ftruncateSync(fd, bytes); } finally { closeSync(fd); }
  const { dev, ino } = regular(path);
  writeFileSync(path + ".id", [dev, ino, bytes].join(" "), { flag: "wx", mode: 0o600 });
}

function disks(dir: string) {
  return readdirSync(dir)
    .filter(f => /^(system|(?:sata|nvme|virtio)-[1-9]\d*)\.raw$/.test(f))
    .sort();
}

function isQemuVm(dir: string): boolean {
  const p = join(dir, "backend");
  return existsSync(p) && readFileSync(p, "utf8").trim() === "qemu-x86_64";
}

function readConfig(dir: string): VmConfig {
  const p = join(dir, "config.json");
  if (!existsSync(p)) return { cpus: 2, memoryGiB: 4, persistentVars: true };
  const raw = JSON.parse(readFileSync(p, "utf8"));
  return {
    cpus: integer(String(raw.cpus ?? 2), 1, 32),
    memoryGiB: integer(String(raw.memoryGiB ?? 4), 2, 128),
    diskGiB: raw.diskGiB !== undefined ? integer(String(raw.diskGiB), 2, 4096) : undefined,
    label: typeof raw.label === "string" ? raw.label : undefined,
    isoPath: raw.isoPath,
    isoRef: raw.isoRef,
    smbiosProduct: raw.smbiosProduct,
    systemSerial: raw.systemSerial,
    verifiedBundle: Boolean(raw.verifiedBundle),
    persistentVars: raw.persistentVars === undefined ? true : Boolean(raw.persistentVars),
  };
}

function writeMeta(dir: string, cfg: VmConfig) {
  const diskGiB = cfg.diskGiB ?? Math.max(2, Math.round(regular(join(dir, "system.raw")).size / GiB));
  const label = (cfg.label || (cfg.isoRef ? "hemlin-iso" : "custom-iso")).replace(/\s+/g, "-");
  writeFileSync(join(dir, "backend"), "qemu-x86_64\n", { mode: 0o600 });
  writeFileSync(join(dir, "vm.meta"), `${cfg.cpus} ${cfg.memoryGiB} ${diskGiB} ${label}\n`, { mode: 0o600 });
}

function saveConfig(dir: string, cfg: VmConfig) {
  writeFileSync(join(dir, "config.json"), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  writeMeta(dir, cfg);
}

async function sha256File(path: string): Promise<string> {
  const sha = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) sha.update(chunk);
  return sha.digest("hex");
}

export async function verifySha256Sums(dir: string, files?: string[]) {
  const sumsPath = join(dir, "SHA256SUMS");
  assert(existsSync(sumsPath), "Missing SHA256SUMS in " + dir);
  const lines = readFileSync(sumsPath, "utf8").trim().split("\n").filter(Boolean);
  const targets = files ?? lines.map(l => {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(l);
    assert(m, "Malformed SHA256SUMS line: " + l);
    return m[2];
  });
  for (const file of targets) {
    assert(!file.includes("/") && !file.includes(".."), "Unsafe filename in SHA256SUMS: " + file);
    const got = await sha256File(join(dir, file));
    assert(lines.includes(got + "  " + file), "Digest mismatch for " + file);
  }
}

async function verifyBundle(dir: string, iso: boolean) {
  await verifySha256Sums(dir, ["OVMF_CODE_4M.fd", "OVMF_VARS_4M.fd", ...(iso ? ["installer.iso"] : [])]);
}

function findIsoInDir(dir: string): string {
  const isos = readdirSync(dir).filter(f => f.endsWith(".iso")).sort();
  assert(isos.length > 0, "No .iso file found in " + dir);
  return join(dir, isos[0]);
}

async function fetchToken(ref: OciRef, authHeader: string | null): Promise<string | null> {
  let realm = "";
  let service = "";
  let scope = `repository:${ref.repository}:pull`;
  if (authHeader && /^Bearer /i.test(authHeader)) {
    const params = Object.fromEntries(
      [...authHeader.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]),
    );
    realm = params.realm || "";
    service = params.service || "";
    scope = params.scope || scope;
  } else if (ref.registry === "ghcr.io") {
    realm = "https://ghcr.io/token";
    service = "ghcr.io";
  } else {
    return null;
  }
  const url = `${realm}?service=${encodeURIComponent(service)}&scope=${encodeURIComponent(scope)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Registry auth failed (${res.status}) for ${ref.canonical}`);
  const data = (await res.json()) as { token?: string; access_token?: string };
  return data.token || data.access_token || null;
}

export function findCachedIso(root: string, rawRef: string): string | null {
  const ref = parseOciRef(rawRef);
  const dir = isoCacheDir(root, ref);
  if (!existsSync(dir) || !existsSync(join(dir, "SHA256SUMS"))) return null;
  const isos = readdirSync(dir).filter(f => f.endsWith(".iso")).sort();
  return isos.length ? join(dir, isos[0]) : null;
}

export async function pullIso(root: string, rawRef: string, refresh = false): Promise<string> {
  const ref = parseOciRef(rawRef);
  const dir = isoCacheDir(root, ref);
  if (!refresh && existsSync(join(dir, "SHA256SUMS"))) {
    try {
      await verifySha256Sums(dir);
      const cached = findIsoInDir(dir);
      console.log(`Using cached ISO ${cached}`);
      return cached;
    } catch {
      // Cache corrupt or incomplete — re-pull below.
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manifestUrl = `https://${ref.registry}/v2/${ref.repository}/manifests/${encodeURIComponent(ref.tag)}`;
  const accept = [
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
  ].join(", ");
  let token = ref.registry === "ghcr.io" ? await fetchToken(ref, null) : null;
  let headers: Record<string, string> = { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  let mres = await fetch(manifestUrl, { headers });
  if (mres.status === 401) {
    token = await fetchToken(ref, mres.headers.get("www-authenticate"));
    headers = { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    mres = await fetch(manifestUrl, { headers });
  }
  if (!mres.ok) {
    throw new Error(`Failed to fetch OCI manifest for ${ref.canonical} (HTTP ${mres.status})`);
  }
  const manifest = (await mres.json()) as {
    layers?: Array<{ digest: string; size: number; mediaType: string; annotations?: Record<string, string> }>;
  };
  const layers = manifest.layers || [];
  assert(layers.length > 0, `OCI artifact ${ref.canonical} has no layers`);

  console.log(`Pulling ${ref.canonical}...`);
  const downloaded: string[] = [];
  for (const layer of layers) {
    const title = layer.annotations?.["org.opencontainers.image.title"] || "";
    const name = basename(title);
    assert(name && name !== "." && name !== ".." && !name.includes("/"), `Unsafe artifact layer name: ${title}`);
    const match = /^sha256:([0-9a-f]{64})$/.exec(layer.digest);
    assert(match, `Unsupported layer digest: ${layer.digest}`);
    const expected = match[1];
    const dest = join(dir, name);
    if (!refresh && existsSync(dest) && (await sha256File(dest)) === expected) {
      downloaded.push(name);
      continue;
    }
    const blobUrl = `https://${ref.registry}/v2/${ref.repository}/blobs/${layer.digest}`;
    const bres = await fetch(blobUrl, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!bres.ok || !bres.body) {
      throw new Error(`Failed to download ${name} from ${ref.canonical} (HTTP ${bres.status})`);
    }
    const tmp = dest + ".part";
    const fd = openSync(tmp, "w", 0o600);
    const hasher = new Bun.CryptoHasher("sha256");
    let received = 0;
    try {
      const reader = bres.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
        received += value.byteLength;
        let offset = 0;
        while (offset < value.byteLength) {
          offset += writeSync(fd, value, offset, value.byteLength - offset);
        }
      }
    } finally {
      closeSync(fd);
    }
    const got = hasher.digest("hex");
    if (got !== expected) {
      rmSync(tmp, { force: true });
      throw new Error(`SHA-256 mismatch for ${name}: expected ${expected}, got ${got}`);
    }
    renameSync(tmp, dest);
    const mb = (received / (1024 * 1024)).toFixed(1);
    console.log(`  ${name} (${mb} MiB)`);
    downloaded.push(name);
  }
  if (existsSync(join(dir, "SHA256SUMS"))) {
    await verifySha256Sums(dir);
  }
  const iso = findIsoInDir(dir);
  console.log(`Verified ${iso}`);
  return iso;
}

type FirmwareChoice = { code: string; vars?: string; persistentVars: boolean };

function findFirmware(root: string, explicitCode?: string, explicitVars?: string): FirmwareChoice {
  const codeFlag = explicitCode || process.env.HEMVM_OVMF_CODE;
  const varsFlag = explicitVars || process.env.HEMVM_OVMF_VARS;
  if (codeFlag || varsFlag) {
    assert(codeFlag && varsFlag, "Provide both --firmware-code and --firmware-vars");
    return { code: realpathSync(codeFlag), vars: realpathSync(varsFlag), persistentVars: true };
  }
  const candidates: Array<{ code: string; vars: string }> = [
    {
      code: join(root, ".cache/firmware/x86_64/OVMF_CODE_4M.fd"),
      vars: join(root, ".cache/firmware/x86_64/OVMF_VARS_4M.fd"),
    },
    {
      code: "/opt/homebrew/share/qemu/edk2-x86_64-code.fd",
      vars: "/opt/homebrew/share/qemu/edk2-i386-vars.fd",
    },
    {
      code: "/usr/local/share/qemu/edk2-x86_64-code.fd",
      vars: "/usr/local/share/qemu/edk2-i386-vars.fd",
    },
    {
      code: "/usr/share/OVMF/OVMF_CODE_4M.fd",
      vars: "/usr/share/OVMF/OVMF_VARS_4M.fd",
    },
    {
      code: join(import.meta.dir, "../bin/nas-deps/OVMF_CODE_4M.fd"),
      vars: join(import.meta.dir, "../bin/nas-deps/OVMF_VARS_4M.fd"),
    },
    {
      code: join(import.meta.dir, "../bin/nas-image/OVMF_CODE_4M.fd"),
      vars: join(import.meta.dir, "../bin/nas-image/OVMF_VARS_4M.fd"),
    },
  ];
  for (const c of candidates) {
    if (existsSync(c.code) && existsSync(c.vars)) {
      return { code: c.code, vars: c.vars, persistentVars: true };
    }
  }
  for (const code of [
    "/opt/homebrew/share/qemu/edk2-x86_64-code.fd",
    "/opt/homebrew/opt/qemu/share/qemu/edk2-x86_64-code.fd",
    "/usr/local/share/qemu/edk2-x86_64-code.fd",
  ]) {
    if (existsSync(code)) {
      return { code, persistentVars: false };
    }
  }
  throw new Error("x86_64 UEFI firmware not found; install qemu or pass --firmware-code and --firmware-vars");
}

function addExtraDisk(dir: string, bus: string, size: string): string {
  assert(["sata", "nvme", "virtio"].includes(bus), "--type must be sata, nvme, or virtio");
  const limit = bus === "sata" ? 5 : 8;
  const index = disks(dir).filter(f => f.startsWith(bus + "-")).length + 1;
  assert(index <= limit, `Disk limit reached for ${bus}`);
  const id = `${bus}-${index}`;
  sparse(join(dir, `${id}.raw`), size);
  return id;
}

export type BootOptions = {
  isoPath?: string;
  media?: "usb" | "cd";
  window?: boolean;
  sshPort?: number;
  portalPort?: number;
  online?: boolean;
  name?: string;
  serialLog?: boolean;
};

export function machine(dir: string, opts: BootOptions = {}) {
  const cfg = readConfig(dir);
  const hasIso = Boolean(opts.isoPath);
  const media = opts.media || "usb";
  assert(media === "usb" || media === "cd", "--media must be usb or cd");
  const file = (name: string) => {
    const p = join(dir, name);
    const st = regular(p);
    if (name.endsWith(".raw")) {
      regular(p + ".id");
      assert.equal(readFileSync(p + ".id", "utf8"), [st.dev, st.ino, st.size].join(" "),
        "Disk was replaced or resized: " + name);
    }
    return p.replaceAll(",", ",,");
  };
  let net = `user,model=virtio-net-pci,restrict=${opts.online ? "off" : "on"}`;
  if (opts.sshPort !== undefined) {
    integer(String(opts.sshPort), 1024, 65535);
    net += `,hostfwd=tcp:127.0.0.1:${opts.sshPort}-:22`;
  }
  if (opts.portalPort !== undefined) {
    integer(String(opts.portalPort), 1024, 65535);
    net += `,hostfwd=tcp:127.0.0.1:${opts.portalPort}-:8199`;
  }
  const serial = cfg.systemSerial ? `,serial=${safeValue(cfg.systemSerial, "system serial")}` : "";
  const useSerialLog = Boolean(opts.window || opts.serialLog);
  const serialArg = useSerialLog
    ? `file:${join(dir, "serial.log").replaceAll(",", ",,")}`
    : "stdio";
  const vmLabel = safeValue((opts.name || basename(dir)).replace(/,/g, " "), "VM name");
  const args = ["-machine", "q35,accel=tcg", "-cpu", "max",
    "-smp", String(cfg.cpus), "-m", String(cfg.memoryGiB * 1024),
    ...(cfg.smbiosProduct ? ["-smbios", `type=1,product=${safeValue(cfg.smbiosProduct, "smbios product")}`] : []),
    "-nodefaults", "-no-reboot",
    "-monitor", "none", "-serial", serialArg,
    "-display", opts.window ? "cocoa,zoom-to-fit=on" : "none",
    ...(opts.window ? ["-name", `HemVM (${vmLabel})`] : []),
    "-device", "VGA", "-device", "qemu-xhci", "-device", "usb-kbd", "-nic", net,
    "-drive", "if=pflash,format=raw,readonly=on,file=" + file("OVMF_CODE_4M.fd")];
  if (cfg.persistentVars !== false && existsSync(join(dir, "vars.fd"))) {
    args.push("-drive", "if=pflash,format=raw,file=" + file("vars.fd"));
  }
  args.push(
    "-drive", "if=none,id=os,format=raw,file=" + file("system.raw"),
    "-device", `virtio-blk-pci,drive=os${serial},bootindex=${hasIso ? 2 : 1}`,
  );
  if (hasIso) {
    const iso = realpathSync(opts.isoPath!);
    regular(iso);
    args.push(
      "-drive", `if=none,id=bootiso,format=raw,readonly=on,${media === "cd" ? "media=cdrom," : ""}file=${iso.replaceAll(",", ",,")}`,
      "-device", `${media === "cd" ? "ide-cd,bus=ide.0" : "usb-storage"},drive=bootiso,bootindex=1`,
    );
  }
  for (const name of disks(dir)) {
    if (name === "system.raw") continue;
    const id = name.slice(0, -4);
    const [bus, index] = id.split("-");
    const idx = integer(index, 1, bus === "sata" ? 5 : 8);
    const device = bus === "sata"
      ? `ide-hd,bus=ide.${idx}`
      : bus === "nvme"
        ? "nvme"
        : "virtio-blk-pci";
    args.push("-drive", `if=none,id=${id},format=raw,file=${file(name)}`,
      "-device", `${device},drive=${id},serial=HEMVM-${id}`);
  }
  return args;
}

function validName(name: string | undefined): string {
  assert(name && /^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/.test(name),
    "VM name must be 1-32 letters, digits or dashes\n\n" + usage);
  return name;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readRunningPid(dir: string): number {
  const p = join(dir, "qemu.pid");
  if (!existsSync(p)) return 0;
  const n = Number(readFileSync(p, "utf8").trim());
  return pidAlive(n) ? n : 0;
}

function bringQemuToFront(pid: number, isDone: () => boolean) {
  if (process.platform !== "darwin") return;
  let attempts = 0;
  const tryFocus = () => {
    if (isDone() || !pidAlive(pid) || attempts++ >= 10) return;
    const script = [
      `tell application "System Events"`,
      `  set pr to first process whose unix id is ${pid}`,
      `  if (count of windows of pr) = 0 then error "no window yet"`,
      `  set frontmost of pr to true`,
      `end tell`,
    ].join("\n");
    const helper = spawn("osascript", ["-e", script], { stdio: "ignore" });
    helper.on("error", () => {});
    helper.on("exit", code => {
      if (code !== 0 && !isDone()) {
        const t = setTimeout(tryFocus, 400);
        t.unref();
      }
    });
  };
  const initial = setTimeout(tryFocus, 500);
  initial.unref();
}

async function tryBindPort(port: number): Promise<number | null> {
  return new Promise(resolvePort => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePort(null));
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      const chosen = typeof addr === "object" && addr ? addr.port : port;
      srv.close(() => resolvePort(chosen));
    });
  });
}

async function pickLoopbackPort(preferred: number): Promise<number> {
  return (await tryBindPort(preferred)) ?? (await tryBindPort(0)) ?? preferred;
}

/** Guest eth0 IPv4 from the serial log ("Portal: http://<ip>:8199/" or the udhcpc lease). */
export function parseGuestPortalIp(serialText: string): string | null {
  const portal = [...serialText.matchAll(/Portal: http:\/\/(\d{1,3}(?:\.\d{1,3}){3}):8199\//g)];
  if (portal.length) return portal[portal.length - 1][1];
  const lease = [...serialText.matchAll(/lease of (\d{1,3}(?:\.\d{1,3}){3})/g)];
  return lease.length ? lease[lease.length - 1][1] : null;
}

/**
 * QEMU user-net (SLIRP) guests live in 10.0.2.0/24 (default lease 10.0.2.15):
 * that address exists only inside the NAT and is reachable from the host
 * solely via the 127.0.0.1 hostfwd. Any other guest address is a real LAN
 * address (bridged/tap, or bare-metal/USB boot) reachable from any device.
 */
export function isQemuUserNetIp(ip: string): boolean {
  return ip.startsWith("10.0.2.");
}

function watchPortal(dir: string, portalPort: number, isDone: () => boolean) {
  let announced = false;
  let attempts = 0;
  const poll = async () => {
    if (isDone() || announced || attempts++ >= 120) return;
    try {
      const res = await fetch(`http://127.0.0.1:${portalPort}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const body = await res.text();
        if (body.includes('"name":"hemlin"')) {
          announced = true;
          let guest = "";
          try {
            const log = join(dir, "serial.log");
            const ip = existsSync(log) ? parseGuestPortalIp(readFileSync(log, "utf8")) : null;
            if (ip && isQemuUserNetIp(ip)) {
              guest = `\n  Guest eth0: http://${ip}:8199/  (QEMU NAT address, bound 0.0.0.0:8199 in guest; use the 127.0.0.1 URL from this Mac)`;
            } else if (ip) {
              guest = `\n  Guest eth0 (LAN): http://${ip}:8199/  (real network address; reachable directly from other devices)`;
            }
          } catch {
            // Serial log unreadable; the host-forward URL above still works.
          }
          console.log(`Portal ready: http://127.0.0.1:${portalPort}/${guest}`);
          return;
        }
      }
    } catch {
      // Guest still booting or portal not listening yet.
    }
    if (!isDone() && !announced) {
      const t = setTimeout(poll, 1000);
      t.unref();
    }
  };
  const initial = setTimeout(poll, 2000);
  initial.unref();
}

async function runQemu(
  dir: string,
  qemuArgs: string[],
  sshPort?: number,
  portalPort?: number,
  window = false,
  name = basename(dir),
  serialLog = false,
): Promise<void> {
  assert(readRunningPid(dir) === 0, "VM is already running (see qemu.pid)");
  rmSync(join(dir, "qemu.pid"), { force: true });
  rmSync(join(dir, "ssh-port"), { force: true });
  rmSync(join(dir, "portal-port"), { force: true });
  if (window) {
    console.log(`Opening QEMU window for ${name} (close the window or press Ctrl-C here to stop)...`);
  } else {
    console.log(`Booting ${name} (headless)...`);
  }
  if (portalPort !== undefined) {
    console.log(`Portal: http://127.0.0.1:${portalPort}/  (this Mac -> guest 0.0.0.0:8199)`);
  }
  if (sshPort !== undefined) {
    console.log(`SSH:    ssh -i ${join(dir, "client")} -p ${sshPort} root@127.0.0.1`);
  }
  if (window || serialLog) {
    console.log(`Serial log: ${join(dir, "serial.log")}`);
  }
  if (!window) {
    console.log("Waiting for portal... Press Ctrl-C to stop.");
  }
  const child = spawn("qemu-system-x86_64", qemuArgs, { stdio: "inherit" });
  const cleanup = () => {
    rmSync(join(dir, "qemu.pid"), { force: true });
    rmSync(join(dir, "ssh-port"), { force: true });
    rmSync(join(dir, "portal-port"), { force: true });
  };
  let exited = false;
  if (child.pid) {
    writeFileSync(join(dir, "qemu.pid"), `${child.pid}\n`, { mode: 0o600 });
    if (sshPort !== undefined) writeFileSync(join(dir, "ssh-port"), `${sshPort}\n`, { mode: 0o600 });
    if (portalPort !== undefined) writeFileSync(join(dir, "portal-port"), `${portalPort}\n`, { mode: 0o600 });
    if (window) bringQemuToFront(child.pid, () => exited);
    if (portalPort !== undefined) watchPortal(dir, portalPort, () => exited);
  }
  const onSig = (sig: NodeJS.Signals) => {
    if (child.pid && pidAlive(child.pid)) child.kill(sig);
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  try {
    const code = await new Promise<number>((res, rej) => {
      child.on("error", rej);
      child.on("exit", (c, sig) => res(sig ? 128 : (c ?? 1)));
    });
    if (code !== 0) process.exitCode = code;
  } finally {
    exited = true;
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    cleanup();
  }
}

async function main(argv: string[]) {
  const [action, ...rest] = argv;
  if (!action || ["help", "-h", "--help"].includes(action) || rest.includes("-h") || rest.includes("--help")) {
    return console.log(usage);
  }
  if (action === "build") {
    const parsed = parseFlags(rest, ["--out", "--recipe"], ["--verbose"]);
    assert(parsed.positionals.length <= 1, usage);
    const out = parsed.values["--out"] || parsed.positionals[0] || join(import.meta.dir, "../bin/nas-image");
    const recipe = realpathSync(parsed.values["--recipe"] || join(import.meta.dir, "../nas/build.sh"));
    regular(recipe);
    const buildArgs = [recipe, "--out", resolve(out), ...(parsed.flags.has("--verbose") ? ["--verbose"] : [])];
    return run("bash", buildArgs);
  }
  const root = vmRoot();
  if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
  if (lstatSync(root).uid === process.getuid!()) {
    // Allow existing ~/.hemvm directories created by earlier HemVM versions.
    assert(lstatSync(root).isDirectory(), "Expected directory at " + root);
  }

  if (action === "pull") {
    const parsed = parseFlags(rest, [], ["--refresh"]);
    assert(parsed.positionals.length <= 1, usage);
    const ref = parsed.positionals[0] || DEFAULT_GHCR_ISO;
    await pullIso(root, ref, parsed.flags.has("--refresh"));
    return;
  }

  if (action === "list") {
    assert(!rest.length, usage);
    const names = readdirSync(root)
      .filter(f => !f.startsWith(".") && lstatSync(join(root, f)).isDirectory() && isQemuVm(join(root, f)))
      .sort();
    return console.log(names.length ? names.join("\n") : "No x86_64 VMs found");
  }

  if (action === "info") {
    assert(rest.length === 1, usage);
    const name = validName(rest[0]);
    const dir = join(root, name);
    privateDir(dir);
    assert(isQemuVm(dir), `${name} is not an x86_64 ISO VM`);
    const cfg = readConfig(dir);
    const pid = readRunningPid(dir);
    console.log(`Name:     ${name}`);
    console.log(`Backend:  qemu-x86_64`);
    console.log(`Status:   ${pid ? `Running (pid ${pid})` : "Stopped"}`);
    console.log(`Shape:    ${cfg.cpus} vCPU, ${cfg.memoryGiB} GiB RAM, ${cfg.diskGiB ?? "?"} GiB disk`);
    console.log(`Firmware: ${cfg.persistentVars !== false ? "UEFI with persistent NVRAM" : "UEFI (ephemeral NVRAM)"}`);
    console.log(`ISO:      ${cfg.isoPath || (cfg.verifiedBundle ? "bundled installer.iso" : "none (disk boot)")}`);
    if (cfg.isoRef) console.log(`Source:   ${cfg.isoRef}`);
    console.log(`Disks:    ${disks(dir).join(", ")}`);
    console.log(`Dir:      ${dir}`);
    return;
  }

  if (action === "create") {
    const parsed = parseFlags(
      rest,
      ["--template", "--disk", "--cpu", "--memory", "--iso", "--image",
       "--firmware-code", "--firmware-vars", "--smbios-product", "--system-serial"],
      [],
      ["--ghcr"],
      ["--extra-disk"],
    );
    assert(parsed.positionals.length === 1, usage);
    const name = validName(parsed.positionals[0]);
    const template = parsed.values["--template"] || "";
    assert(!template || ["hemlin-x86_64", "custom-iso"].includes(template),
      "--template must be hemlin-x86_64 or custom-iso");
    const size = parsed.values["--disk"] || "16";
    const cpus = integer(parsed.values["--cpu"] || "2", 1, 32);
    const memoryGiB = integer(parsed.values["--memory"] || "4", 2, 128);
    const diskGiB = integer(size, 2, 4096);
    const useGhcr = parsed.flags.has("--ghcr") || (template === "hemlin-x86_64" && !parsed.values["--iso"] && !parsed.values["--image"]);
    const sourceCount = Number(Boolean(parsed.values["--iso"])) + Number(Boolean(parsed.values["--image"])) + Number(useGhcr);
    assert(sourceCount <= 1, "Pass at most one of --ghcr, --iso, or --image");

    const dir = join(root, name), key = join(dir, "client");
    assert(!existsSync(dir), `Profile ${name} already exists at ${dir}`);
    const cfg: VmConfig = {
      cpus,
      memoryGiB,
      diskGiB,
      label: template || (useGhcr ? "hemlin-x86_64" : "custom-iso"),
    };
    if (parsed.values["--smbios-product"]) cfg.smbiosProduct = safeValue(parsed.values["--smbios-product"], "smbios product");
    if (parsed.values["--system-serial"]) cfg.systemSerial = safeValue(parsed.values["--system-serial"], "system serial");

    if (parsed.values["--image"]) {
      const image = realpathSync(parsed.values["--image"]);
      await verifyBundle(image, true);
      mkdirSync(dir, { mode: 0o700 });
      for (const f of ["installer.iso", "OVMF_CODE_4M.fd", "OVMF_VARS_4M.fd", "SHA256SUMS"])
        copyFileSync(join(image, f), join(dir, f), constants.COPYFILE_EXCL);
      copyFileSync(join(dir, "OVMF_VARS_4M.fd"), join(dir, "vars.fd"), constants.COPYFILE_EXCL);
      await verifyBundle(dir, true);
      cfg.verifiedBundle = true;
      cfg.persistentVars = true;
    } else {
      let isoPath: string | undefined;
      if (useGhcr) {
        const ref = parsed.values["--ghcr"] || DEFAULT_GHCR_ISO;
        isoPath = await pullIso(root, ref);
        cfg.isoRef = parseOciRef(ref).canonical;
      } else if (parsed.values["--iso"]) {
        isoPath = realpathSync(parsed.values["--iso"]);
        regular(isoPath);
        assert(isoPath.endsWith(".iso"), "--iso expects an .iso file");
      }
      if (isoPath) cfg.isoPath = isoPath;
      const fw = findFirmware(root, parsed.values["--firmware-code"], parsed.values["--firmware-vars"]);
      mkdirSync(dir, { mode: 0o700 });
      copyFileSync(fw.code, join(dir, "OVMF_CODE_4M.fd"), constants.COPYFILE_EXCL);
      if (fw.persistentVars && fw.vars) {
        copyFileSync(fw.vars, join(dir, "OVMF_VARS_4M.fd"), constants.COPYFILE_EXCL);
        copyFileSync(join(dir, "OVMF_VARS_4M.fd"), join(dir, "vars.fd"), constants.COPYFILE_EXCL);
        cfg.persistentVars = true;
      } else {
        cfg.persistentVars = false;
        console.log("Note: using read-only UEFI firmware (no OVMF_VARS template found; disk boot still works via bootindex).");
      }
    }
    sparse(join(dir, "system.raw"), String(diskGiB));
    const extras = parsed.multi["--extra-disk"] || [];
    for (const spec of extras) {
      const m = /^(sata|nvme|virtio):([1-9]\d*)$/.exec(spec);
      assert(m, "Invalid --extra-disk value (expected sata|nvme|virtio:GIB): " + spec);
      addExtraDisk(dir, m[1], m[2]);
    }
    saveConfig(dir, cfg);
    run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    return console.log(`Created VM ${name} (${cpus} CPU, ${memoryGiB} GiB RAM, ${diskGiB} GiB disk) at ${dir}`);
  }

  if (action === "attach") {
    const parsed = parseFlags(rest, ["--iso"], [], ["--ghcr"]);
    assert(parsed.positionals.length === 1, usage);
    const name = validName(parsed.positionals[0]);
    const dir = join(root, name);
    privateDir(dir);
    assert(isQemuVm(dir), `${name} is not an x86_64 ISO VM`);
    assert(readRunningPid(dir) === 0, "Stop the VM before attaching an ISO");
    const useGhcr = parsed.flags.has("--ghcr");
    assert(Number(Boolean(parsed.values["--iso"])) + Number(useGhcr) === 1, "Pass either --ghcr [REF] or --iso PATH");
    const cfg = readConfig(dir);
    if (useGhcr) {
      const ref = parsed.values["--ghcr"] || DEFAULT_GHCR_ISO;
      cfg.isoPath = await pullIso(root, ref);
      cfg.isoRef = parseOciRef(ref).canonical;
    } else {
      const iso = realpathSync(parsed.values["--iso"]);
      regular(iso);
      assert(iso.endsWith(".iso"), "--iso expects an .iso file");
      cfg.isoPath = iso;
      delete cfg.isoRef;
    }
    saveConfig(dir, cfg);
    return console.log(`Attached ${cfg.isoPath} to ${name}`);
  }

  if (action === "eject") {
    assert(rest.length === 1, usage);
    const name = validName(rest[0]);
    const dir = join(root, name);
    privateDir(dir);
    assert(isQemuVm(dir), `${name} is not an x86_64 ISO VM`);
    assert(readRunningPid(dir) === 0, "Stop the VM before ejecting its ISO");
    const cfg = readConfig(dir);
    delete cfg.isoPath;
    delete cfg.isoRef;
    saveConfig(dir, cfg);
    return console.log(`Ejected ISO from ${name}; next boot uses the installed disk`);
  }

  if (action === "delete") {
    const parsed = parseFlags(rest, [], ["--yes"]);
    assert(parsed.positionals.length === 1, usage);
    const name = validName(parsed.positionals[0]);
    assert(parsed.flags.has("--yes"), `Refusing to delete ${name} without --yes`);
    const dir = join(root, name);
    privateDir(dir);
    assert(isQemuVm(dir), `${name} is not an x86_64 ISO VM (use hemvm delete ${name})`);
    assert(readRunningPid(dir) === 0, `Stop ${name} before deleting it`);
    rmSync(dir, { recursive: true });
    return console.log("Deleted VM " + name);
  }

  if (action === "disk") {
    const [sub, ...subRest] = rest;
    if (sub === "list") {
      assert(subRest.length === 1, usage);
      const name = validName(subRest[0]);
      const dir = join(root, name);
      privateDir(dir);
      regular(join(dir, "system.raw"));
      for (const f of disks(dir)) console.log(f, regular(join(dir, f)).size / GiB, "GiB");
      return;
    }
    if (sub === "add") {
      const parsed = parseFlags(subRest, ["--type", "--size"]);
      assert(parsed.positionals.length === 1, usage);
      const name = validName(parsed.positionals[0]);
      const bus = parsed.values["--type"];
      const size = parsed.values["--size"];
      assert(bus && ["sata", "nvme", "virtio"].includes(bus) && size, usage);
      const dir = join(root, name);
      privateDir(dir);
      assert(readRunningPid(dir) === 0, "Stop the VM before adding disks");
      regular(join(dir, "system.raw"));
      const id = addExtraDisk(dir, bus, size);
      return console.log(`Added ${id} (${size} GiB) to ${name} for next boot`);
    }
    throw new Error(usage);
  }

  if (action === "key") {
    assert(rest.length === 1, usage);
    const name = validName(rest[0]);
    const dir = join(root, name), key = join(dir, "client");
    privateDir(dir);
    return console.log(readFileSync(key + ".pub", "utf8").trim());
  }

  if (action === "forward") {
    const parsed = parseFlags(rest, ["--ssh", "--guest-port", "--host-port"]);
    assert(parsed.positionals.length === 1 && parsed.values["--guest-port"], usage);
    const name = validName(parsed.positionals[0]);
    const dir = join(root, name), key = join(dir, "client");
    privateDir(dir);
    regular(key);
    const sshRaw = parsed.values["--ssh"] ||
      (existsSync(join(dir, "ssh-port")) ? readFileSync(join(dir, "ssh-port"), "utf8").trim() : "");
    assert(sshRaw, "Pass --ssh PORT (no running ssh-port recorded for " + name + ")");
    const ssh = integer(sshRaw, 1024, 65535);
    const guestPort = integer(parsed.values["--guest-port"], 1, 65535);
    const hostPort = integer(parsed.values["--host-port"] || String(guestPort), 1024, 65535);
    console.log(`Forwarding http://127.0.0.1:${hostPort}/ -> guest 127.0.0.1:${guestPort} over SSH`);
    return run("ssh", ["-F", "/dev/null", "-o", "IdentitiesOnly=yes", "-o", "ExitOnForwardFailure=yes",
      "-o", "UserKnownHostsFile=" + join(dir, "known_hosts"), "-o", "StrictHostKeyChecking=ask",
      "-NT", "-L", `127.0.0.1:${hostPort}:127.0.0.1:${guestPort}`, "-i", key, "-p", String(ssh), "root@127.0.0.1"]);
  }

  if (action === "boot") {
    const parsed = parseFlags(
      rest,
      ["--media", "--ssh", "--portal-port"],
      ["--window", "--headless", "--online", "--no-portal", "--no-ssh", "--serial-stdio"],
      ["--iso", "--ghcr"],
    );
    assert(parsed.positionals.length === 1, usage);
    assert(!(parsed.flags.has("--window") && parsed.flags.has("--headless")), "Pass either --window or --headless");
    assert(!(parsed.flags.has("--no-portal") && parsed.values["--portal-port"]), "Pass either --portal-port or --no-portal");
    const name = validName(parsed.positionals[0]);
    const useIso = parsed.flags.has("--iso");
    const useGhcr = parsed.flags.has("--ghcr");
    assert(!(useIso && useGhcr), "Pass either --iso or --ghcr, not both");
    const media = parsed.values["--media"];
    assert(!media || ["usb", "cd"].includes(media), "--media must be usb or cd");
    const dir = join(root, name);
    privateDir(dir);
    regular(join(dir, "system.raw"));
    const cfg = readConfig(dir);
    let isoPath: string | undefined;
    if (useGhcr) {
      const ref = parsed.values["--ghcr"] || cfg.isoRef || DEFAULT_GHCR_ISO;
      isoPath = await pullIso(root, ref);
    } else if (useIso) {
      if (parsed.values["--iso"]) {
        isoPath = realpathSync(parsed.values["--iso"]);
      } else if (cfg.verifiedBundle) {
        await verifyBundle(dir, true);
        isoPath = join(dir, "installer.iso");
      } else if (cfg.isoPath) {
        isoPath = cfg.isoPath;
      } else {
        throw new Error("No ISO configured for this VM; pass --iso /path/to/file.iso or --ghcr");
      }
      assert(isoPath.endsWith(".iso"), "--iso expects an .iso file");
      regular(isoPath);
    } else if (cfg.isoPath && existsSync(cfg.isoPath)) {
      isoPath = cfg.isoPath;
    } else if (cfg.verifiedBundle) {
      await verifyBundle(dir, false);
    }
    const window = parsed.flags.has("--window");
    const serialLog = window || !parsed.flags.has("--serial-stdio");
    assert(!(parsed.flags.has("--no-ssh") && parsed.values["--ssh"]), "Pass either --ssh or --no-ssh");
    const sshPort = parsed.flags.has("--no-ssh") ? undefined : parsed.values["--ssh"]
      ? integer(parsed.values["--ssh"], 1024, 65535)
      : await pickLoopbackPort(22220);
    const portalPort = parsed.flags.has("--no-portal")
      ? undefined
      : parsed.values["--portal-port"]
        ? integer(parsed.values["--portal-port"], 1024, 65535)
        : await pickLoopbackPort(8199);
    const opts: BootOptions = {
      isoPath,
      media: (media as "usb" | "cd") || "usb",
      window,
      online: parsed.flags.has("--online"),
      sshPort,
      portalPort,
      name,
      serialLog,
    };
    await runQemu(dir, machine(dir, opts), sshPort, portalPort, window, name, serialLog);
    return;
  }
  throw new Error(usage);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
