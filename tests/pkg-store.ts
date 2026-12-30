import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

// On hosts that cannot launch a sandboxed compiler, exercise the same
// lifecycle with two pinned, already-built archives in the warm store.
function unpackRecipe(root: string) {
  mkdirSync(join(root, "package/bin"), { recursive: true });
  mkdirSync(join(root, "warm/sources"), { recursive: true });
  const hashes: Record<string, string> = {};
  for (const version of ["1.0.0", "2.0.0"]) {
    writeFileSync(join(root, "package/bin/probe"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    const archive = execFileSync("tar", ["--format=ustar", "-cf", "-", "package/bin/probe"],
      { cwd: root, env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" } });
    hashes[version] = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
    writeFileSync(join(root, "warm/sources", hashes[version]), archive);
  }
  return `const hashes = ${JSON.stringify(hashes)}
export default thorn.unpack({
  name: "probe", version: thorn.version, platform: thorn.platform,
  archives: [{ url: "https://fixture.invalid/" + thorn.version + ".tar", sha256: hashes[thorn.version], prefix: "*" }],
})`;
}

function proof(root: string, cli: string) {
  const repo = join(root, "mirror");
  const env = { HOME: root, PATH: process.env.PATH, THORN_REGISTRY_URL: repo };
  for (const dir of ["probe", ".index"]) mkdirSync(join(repo, dir), { recursive: true });
  writeFileSync(join(repo, ".index/probe.json"), '{"versions":["2.0.0","1.0.0"]}');
  writeFileSync(join(repo, "probe/package.json"), '{"description":"offline fixture"}');
  writeFileSync(join(repo, "probe/default.js"), process.argv[3] === "--unpack" ? unpackRecipe(root) : `
export default thorn.build({
  name: "probe", version: thorn.version,
  script: \`mkdir -p "$out/bin"
           printf '#!/bin/sh\\\\necho \${thorn.version}\\\\n' > "$out/bin/probe"
           chmod +x "$out/bin/probe"\`,
})
`);
  function run(cwd: string, args: string[], success = true) {
    const p = Bun.spawnSync(args, { cwd, env });
    assert.equal(p.exitCode === 0, success, `${args.join(" ")}\n${p.stdout}${p.stderr}`);
    return p.stdout.toString().trim();
  }
  const git = (...args: string[]) => run(repo, ["git", ...args]);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");

  const store = (name: string, ok = true) => (...args: string[]) =>
    run(root, [cli, "pkg", "--offline", "--home", join(root, name), "--bin", join(root, name + "-bin"), ...args], ok);
  const pkg = store("cold"), reject = store("cold", false), warm = store("warm");
  function active(version: string) {
    assert.equal(pkg("list"), "probe@" + version);
    assert.equal(run(root, [join(root, "cold-bin/probe")]), version);
  }

  assert.equal(warm("refresh"), git("rev-parse", "HEAD"));
  assert.match(pkg("info", "probe", "--registry", repo), /probe/);
  assert.match(pkg("list"), /No packages/);
  reject("gc", "--apply", "--home=");
  reject("refresh", "--registry", "--offline");
  reject("rollback");
  pkg("refresh");
  reject("sync", root, "--platform", "linux-arm64");
  const cache = join(root, "cache");
  for (const version of ["1.0.0", "2.0.0"]) {
    const project = join(root, version);
    mkdirSync(project);
    writeFileSync(join(project, "project.js"), `export default thorn.import("probe@${version}")\n`);
    reject("sync", project);
    assert(JSON.parse(warm("lock", project)).created);
    assert(!JSON.parse(warm("lock", project)).changed);
    const { digest } = JSON.parse(warm("pack", project, cache));
    const index = JSON.parse(readFileSync(join(cache, digest + ".json"), "utf8"));
    const blob = join(cache, index.records.at(-1).blob + ".tar.zst");
    const original = readFileSync(blob);
    unlinkSync(blob);
    reject("restore", cache, digest);
    writeFileSync(blob, "damaged");
    reject("restore", cache, digest);
    writeFileSync(blob, original);
    reject("restore", cache, "0".repeat(64));
    if (version === "2.0.0") active("1.0.0");
    assert.equal(JSON.parse(pkg("restore", cache, digest)).added, 1);
    assert.equal(JSON.parse(pkg("build", project)).built, 0);
    pkg("sync", project);
    active(version);
  }
  pkg("sync", join(root, "2.0.0")); // Repeating a selection must preserve the predecessor.
  const orphan = join(root, "cold/sources", "a".repeat(64));
  writeFileSync(orphan, "unreferenced");
  assert(JSON.parse(pkg("gc")).length && existsSync(orphan));
  assert(JSON.parse(pkg("gc", "--apply")).length && !existsSync(orphan));
  assert.deepEqual(JSON.parse(pkg("gc", "--apply")), []);
  pkg("rollback");
  active("1.0.0");
  pkg("uninstall", "probe");
  assert.match(pkg("list"), /No packages/);
  pkg("rollback");
  active("1.0.0");
  console.log("PASS mirror + locked A/B offline cache + corruption + sync + GC + rollback + last removal");
}

assert(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === "--unpack"),
  "usage: bun tests/pkg-store.ts HEMVM [--unpack]");
const root = realpathSync(mkdtempSync(join(tmpdir(), "pkg-store-")));
try {
  proof(root, resolve(process.argv[2]));
} finally {
  // Thorn marks restored directories read-only. Do not follow profile links.
  Bun.spawnSync(["chmod", "-R", "-P", "u+w", root]);
  rmSync(root, { recursive: true, force: true });
}
