// Integration test using published bootstrap inputs and local per-preset archives.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256File } from "../vm/isolate";

const version = "0.4.2";
const prefix = "hemlin-os-" + version;
const mirror = resolve(process.argv[2] || "dist/seed-trial-042");
const tmp = mkdtempSync(join(tmpdir(), "hemvm-mirror-"));
const cache = join(".hemvm", ".cache", "v" + version);
const dir = join(tmp, cache);
const seeds = join(dir, prefix + "-thorn-seeds");
async function run(preset: string, digest: string, offline = false, expected = true) {
  const env = { ...process.env, HOME: tmp,
    HEMVM_SEED_MIRROR: pathToFileURL(offline ? join(tmp, "absent") : mirror).href,
    ["HEMVM_" + preset.toUpperCase() + "_SEED_SHA256"]: digest };
  for (const key of ["HEMVM_BOOTSTRAP_IMAGES", "HEMVM_BOOTSTRAP_SEED", "HEMVM_RELEASE_DER"]) delete env[key];
  const proc = Bun.spawn(["bin/hemvm", "native", "cache-bootstrap", preset], {env, stdout:"pipe", stderr:"pipe"});
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  assert.equal(code === 0, expected, out + err);
  if (expected) assert.match(out, /Verified/);
  return out + err;
}
try {
  mkdirSync(dir, {recursive:true});
  for (const name of ["release.der", prefix + "-aarch64-bootstrap"]) {
    cpSync(join(homedir(), cache, name), join(dir, name), {recursive:true});
  }
  for (const preset of ["runtime", "reference"]) {
    const archive = prefix + "-" + preset + "-seed.tar.zst";
    const digest = await sha256File(join(mirror, archive));
    const seed = join(seeds, preset + "-seed");
    assert.match(await run(preset, "0".repeat(64), false, false), /SHA-256 mismatch/);
    assert(!existsSync(seed));
    assert(!existsSync(join(dir, archive)));
    await Promise.all([run(preset, digest), run(preset, digest)]);
    assert(!existsSync(join(dir, prefix + "-thorn-seeds.tar.zst")));
    if (preset === "runtime") assert.deepEqual(readdirSync(seeds), ["runtime-seed"]);
    const blob = readdirSync(seed).find(x => /^[0-9a-f]{64}$/.test(x))!;
    unlinkSync(join(seed, blob));
    await run(preset, digest, true);
    assert(existsSync(join(seed, blob)));
    unlinkSync(join(dir, archive));
    await run(preset, digest, true);
    unlinkSync(join(seed, "deployment.sig"));
    writeFileSync(join(seed, "deployment.sig"), new Uint8Array(64));
    await run(preset, digest, true, false);
    assert(!readdirSync(dir).some(name => name.includes(".part.") || name.startsWith(".seeds.")));
    console.log("PASS", preset, "digest, concurrent starts, missing blob repair, offline replay and bad signature rejection");
  }
} finally {
  rmSync(tmp, {recursive:true, force:true});
}
