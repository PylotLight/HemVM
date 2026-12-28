// bun scripts/artifact.ts publish IMAGE_DIR PRIVATE_PEM NEW_DIR
// bun scripts/artifact.ts sign IMAGE_DIR PRIVATE_PEM
// bun scripts/artifact.ts acquire DIR_OR_HTTPS PUBLIC_PEM PROFILE VERSION NEW_DIR
import { createPrivateKey, createPublicKey, sign, verify, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, renameSync, rmSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";

const [action, source, keyPath, profile, version, dest] = Bun.argv.slice(2);
const signing = action === "sign" || action === "publish";
if (!(action === "sign" && Bun.argv.length === 5 || action === "publish" && Bun.argv.length === 6 ||
    action === "acquire" && Bun.argv.length === 8))
  throw Error("Expected sign DIR PRIVATE_PEM, publish DIR PRIVATE_PEM NEW_DIR or acquire SOURCE PUBLIC_PEM PROFILE VERSION NEW_DIR");
const destination = action === "publish" ? profile : dest;
const remote = source.startsWith("https://");
if ((remote && signing) || (!remote && source.includes("://"))) throw Error("Expected local directory or HTTPS acquisition");
const key = (signing ? createPrivateKey : createPublicKey)(readFileSync(keyPath));
if (key.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519 key");
async function stream(name: string) {
  if (!remote) return createReadStream(join(source, name));
  const response = await fetch(source.replace(/\/$/, "") + "/" + name, { redirect: "error", signal: AbortSignal.timeout(900_000) });
  if (!response.ok || !response.body) throw Error("Cannot download " + name);
  return Readable.fromWeb(response.body);
}
async function metadata(name: string) {
  let bytes = Buffer.alloc(0);
  for await (const chunk of await stream(name)) {
    if (bytes.length + chunk.length > 16384) throw Error("Oversized " + name);
    bytes = Buffer.concat([bytes, chunk]);
  }
  return bytes;
}
const manifest = await metadata("MANIFEST");
const signature = signing ? sign(null, manifest, key) : await metadata("MANIFEST.sig");
if (!signing && !verify(null, manifest, key, signature)) throw Error("Invalid signature");
const lines = manifest.toString().trimEnd().split("\n");
function field(name: string) {
  const matches = lines.filter(line => line.startsWith(name + "="));
  if (matches.length !== 1) throw Error("Expected one " + name);
  return matches[0].slice(name.length + 1);
}
if (field("product") !== "hemlin-os" || field("arch") !== "aarch64" || field("format") !== "ext2" ||
    !field("profile") || !field("version") ||
    (!signing && (field("profile") !== profile || field("version") !== version)))
  throw Error("Unexpected image identity");
const payloads = new Map([
  ["runtime", "kernel+rootfs+ssh+docker+k3s"],
  ["nas-full", "kernel+rootfs+ssh+nasd+portal"],
  ["cloud-base", "kernel+rootfs+ssh+nasd+portal"],
  ["sbc-minimal", "kernel+rootfs+nasd+portal"],
]);
const target = field("target");
const expected = payloads.get(target);
if (!expected || target !== field("profile") || ![expected, expected + "+thorn"].includes(field("payload")))
  throw Error("Unexpected target or payload");
if (destination && lstatSync(destination, { throwIfNoEntry: false })) throw Error("Destination already exists");
const stage = action === "sign" ? null : mkdtempSync(resolve(destination) + ".partial-");
try {
  for (const name of ["Image", "rootfs.ext2"]) {
    const hash = createHash("sha256");
    const input = await stream(name);
    const limit = name === "Image" ? 128 * 1024 ** 2 : 4 * 1024 ** 3;
    let size = 0;
    function update(chunk: Uint8Array) {
      size += chunk.length;
      if (size > limit) throw Error("Oversized " + name);
      hash.update(chunk);
    }
    if (stage) {
      await pipeline(input, async function* (chunks) {
        for await (const chunk of chunks) { update(chunk); yield chunk; }
      }, createWriteStream(join(stage, name), { flags: "wx" }));
    } else {
      for await (const chunk of input) update(chunk);
    }
    const entries = lines.filter(line => line.startsWith("sha256 " + name + " "));
    if (!size || entries.length !== 1 || entries[0] !== "sha256 " + name + " " + hash.digest("hex"))
      throw Error("Digest mismatch for " + name);
  }
  if (stage) writeFileSync(join(stage, "MANIFEST"), manifest, { flag: "wx" });
  writeFileSync(join(stage ?? source, "MANIFEST.sig"), signature, { flag: "wx" });
  if (stage) renameSync(stage, destination);
} finally {
  if (stage) rmSync(stage, { recursive: true, force: true });
}
