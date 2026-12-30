// Offline comparison. Inputs are data only, never shell expressions or device paths to open.
import { readFileSync, statSync } from "node:fs";

type Finding = { item: string; status: "blocked" | "unknown" | "present"; evidence: string };
type Capabilities = {
  architecture: string;
  drivers?: string[];
  modules?: string[];
  services?: string[];
  features?: string[];
  zfs?: string;
  kernel?: string;
};

function capabilities(input: unknown): Capabilities {
  if (!input || typeof input !== "object") throw Error("Missing capabilities");
  const c = input as Capabilities;
  if (!["x86_64", "aarch64"].includes(c.architecture)) throw Error("Unsupported image architecture");
  for (const key of ["drivers", "modules", "services", "features"] as const) {
    const values = c[key];
    if (values !== undefined && (!Array.isArray(values) || values.some(x => typeof x !== "string" || !x))) {
      throw Error("Invalid capability list " + key);
    }
  }
  if ([c.zfs, c.kernel].some(x => x !== undefined && typeof x !== "string")) throw Error("Invalid versions");
  return c;
}

export function auditMigration(input: string, image: unknown) {
  const target = capabilities(image);
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const add = (item: string, status: Finding["status"], evidence: string) =>
    findings.push({ item, status, evidence });
  const rows = input.split(/\r?\n/).filter(Boolean);
  if (rows.length > 16384) throw Error("Inventory too large");
  for (const line of rows) {
    const [kind, value, ...details] = line.split("\t");
    if (!value || line.length > 2048 || /[\x00-\x08\x0b-\x1f]/.test(line)) throw Error("Malformed inventory");
    if (kind === "arch" && seen.has(kind)) throw Error("Duplicate architecture");
    seen.add(kind);
    switch (kind) {
      case "arch":
        add(kind, value === target.architecture ? "present" : "blocked", value + " → " + target.architecture);
        break;
      case "driver":
      case "service":
      case "feature": {
        const list = kind === "driver" ? target.drivers : kind === "service" ? target.services : target.features;
        const item = kind + "/" + value;
        if (kind === "driver" && !list && target.modules?.includes(value)) {
          add(item, "present", "initrd module present, requires hardware test");
          break;
        }
        const soft = kind === "feature" && details[0] === "enabled";
        add(item, list?.includes(value) ? "present" : !list || soft ? "unknown" : "blocked",
          [list ? "declared image capability list" : "no target evidence", ...details].join(" · "));
        break;
      }
      case "zfs":
        add(kind, target.zfs === value ? "present" : "unknown", value + " → " + (target.zfs ?? "unknown") + ", verify pool features");
        break;
      case "pv":
      case "hostPath":
      case "pool":
      case "workload":
      case "share":
        add(kind + "/" + value, "unknown", [...details, "requires a restore or client test"].join(" · "));
        break;
      case "snapshots":
        if (!/^\d+$/.test(value)) throw Error("Invalid snapshot count");
        add(kind, Number(value) === 0 ? "blocked" : "unknown", value + " snapshots, verify independent backup");
        break;
      case "unknown":
        add(value, "unknown", "inventory unavailable");
        break;
      default: throw Error("Unknown inventory field " + kind);
    }
  }
  if (!seen.has("arch")) throw Error("Missing architecture");
  for (const kind of ["driver", "service", "pool", "feature", "pv", "snapshots"]) {
    if (!seen.has(kind)) add(kind, "unknown", "no inventory rows");
  }
  return { authorizesWrites: false, kernel: target.kernel, findings };
}

function read(path: string) {
  const st = statSync(path);
  if (!st.isFile() || st.size > 4 * 1024 * 1024) throw Error("Expected regular file of at most 4 MiB");
  return readFileSync(path, "utf8");
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length !== 2 || args.includes("--help")) {
    console.log("usage: hemvm audit migration INVENTORY.tsv CAPABILITIES.json");
    process.exit(args.includes("--help") ? 0 : 2);
  }
  try {
    console.log(JSON.stringify(auditMigration(read(args[0]), JSON.parse(read(args[1]))), null, 2));
  } catch (error) {
    console.error("Inventory comparison failed:", (error as Error).message);
    process.exit(1);
  }
}
