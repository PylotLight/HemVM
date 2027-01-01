#!/usr/bin/env bun
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

const image = "ghcr.io/cirruslabs/android-sdk:36";
const help = [
  "usage: hemvm [-p NAME] android build [PROJECT] [options]",
  "Build a Gradle wrapper project (default .) on a running Docker engine.",
  "  --context NAME    Docker context (default hemlin, or select with -p)",
  "  --task TASK       One Gradle task, e.g. :app:bundleRelease (default assembleDebug)",
  "  --command CMD     Run a shell build command instead of Gradle (script projects)",
  "  --artifact GLOB   Workspace-relative artifact glob for --command (repeatable, required)",
  "  --output DIR      New directory for APK/AAB files (default PROJECT/hemvm-android/<job>)",
  "  --image REF       Trusted compatible SDK image (default " + image + ")",
  "  --platform ARCH   Docker platform (default linux/amd64 for the default image,",
  "                    omitted for custom --image to use its native architecture)",
  "  --cache-dir PATH  Extra project-scoped cache volume path (repeatable, e.g. /root/.blood)",
  "  --no-cache        Use a fresh Gradle home and debug key for this job",
  "  --keystore FILE   Sign a single artifact offline (default task assembleRelease)",
  "  --alias NAME      Signing key alias. Keep the keystore outside PROJECT.",
  "                    Set HEMVM_ANDROID_STORE_PASSWORD and optionally HEMVM_ANDROID_KEY_PASSWORD.",
  "  -h, --help        Show this help",
].join("\n");

// Never propagate signing passwords to tar, Docker, or credential helpers.
const { HEMVM_ANDROID_STORE_PASSWORD: storePass, HEMVM_ANDROID_KEY_PASSWORD: keyPass, ...env } = process.env;

function signing(project: string, keystore?: string, alias?: string) {
  if (keystore === undefined && alias === undefined) return;
  if (!keystore || !alias || alias.startsWith("-")) throw Error("Signing requires --keystore FILE and --alias NAME");
  const path = realpathSync(keystore);
  if (!statSync(path).isFile() || !relative(project, path).startsWith("../")) {
    throw Error("Use a keystore file outside the project");
  }
  if (!storePass || keyPass === "" || /[\r\n]/.test(storePass + (keyPass ?? ""))) {
    throw Error("Set HEMVM_ANDROID_STORE_PASSWORD and optional HEMVM_ANDROID_KEY_PASSWORD to nonempty single lines");
  }
  return { path, alias, passwords: storePass + "\n" + (keyPass ?? storePass) + "\n" };
}

// Only send regular files. In particular, do not follow symlinks out of the project.
const skip = /^(?:\.git|\.gradle|\.kotlin|\.idea|\.cxx|build|hemvm-android|local\.properties|key\.properties|keystore\.properties|signing\.properties|\.env(?:\..*)?|.*\.(?:jks|keystore|p12|pfx|pem|key))$/i;
function snapshot(project: string, archive: string, key?: string) {
  const files: string[] = [];
  const secret = key ? statSync(key) : undefined;
  function walk(dir: string) {
    for (const item of readdirSync(join(project, dir), { withFileTypes: true })) {
      if (skip.test(item.name)) continue;
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      if (!item.isFile()) continue;
      if (secret) {
        const entry = statSync(join(project, path));
        if (entry.dev === secret.dev && entry.ino === secret.ino) throw Error("Keystore linked inside project");
      }
      files.push("./" + path);
    }
  }
  walk("");
  const tarFlags = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
  execFileSync("tar", [...tarFlags, "-cf", archive, "--null", "-T", "-"], {
    input: files.join("\0") + "\0", cwd: project, env: { ...env, COPYFILE_DISABLE: "1" },
  });
}

async function container(context: string, sdk: string, platform: string | undefined, flags: string[], script: string,
                         args: string[], input: AsyncIterable<Buffer>, output: string) {
  const code = readFileSync(join(import.meta.dir, "android", script + ".sh"), "utf8");
  const fd = openSync(output, "wx", 0o600);
  const platformFlags = platform ? ["--platform", platform] : [];
  try {
    const child = spawn("docker", [
      "--context", context, "run", "--rm", "-i", ...platformFlags,
      ...flags, "--entrypoint", "bash", sdk, "-c", code, script, ...args,
    ], { env, stdio: ["pipe", fd, "inherit"] });
    const status = new Promise<void>((ok, fail) => {
      child.once("error", fail);
      child.once("close", (exit, signal) => exit === 0 ? ok() : fail(Error(script + " container failed (" + (signal ?? exit) + ")")));
    });
    await Promise.all([status, pipeline(input, child.stdin)]);
  } finally {
    closeSync(fd);
  }
  if (!statSync(output).size) throw Error(script + " returned no data");
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2), allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" }, context: { type: "string", multiple: true },
      task: { type: "string" }, command: { type: "string" }, artifact: { type: "string", multiple: true },
      output: { type: "string" }, image: { type: "string" }, platform: { type: "string" },
      "cache-dir": { type: "string", multiple: true },
      keystore: { type: "string" }, alias: { type: "string" }, "no-cache": { type: "boolean" },
    },
  });
  if (values.help || !positionals.length) return console.log(help);
  if (positionals[0] !== "build" || positionals.length > 2) throw Error(help);
  if ((values.context?.length ?? 0) > 1) throw Error("Select only one Docker context");
  if (env.HEMVM_INSTANCE !== undefined && env.HEMLIN_INSTANCE !== undefined && env.HEMVM_INSTANCE !== env.HEMLIN_INSTANCE) {
    throw Error("HEMVM_INSTANCE and HEMLIN_INSTANCE disagree");
  }
  const context = values.context?.[0] ?? env.HEMVM_INSTANCE ?? env.HEMLIN_INSTANCE ?? "hemlin";
  const sdk = values.image ?? image;
  const platform = values.platform ?? (values.image === undefined ? "linux/amd64" : undefined);
  if (!context || !sdk || sdk.startsWith("-")) throw Error("Invalid Docker context or image");
  if (platform !== undefined && !/^[a-z0-9_]+\/[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?$/.test(platform)) {
    throw Error("Invalid --platform: " + platform);
  }
  const cacheDirs: string[] = [];
  for (const raw of values["cache-dir"] ?? []) {
    const dir = raw.replace(/\/+$/, "");
    if (!dir.startsWith("/") || /[\s:\x00-\x1f]/.test(dir) || /(^|\/)\.\.?(\/|$)/.test(dir) ||
        dir === "/" || dir === "/workspace" || dir.startsWith("/workspace/") ||
        dir === "/tmp" || dir.startsWith("/tmp/")) {
      throw Error("Invalid --cache-dir: " + raw);
    }
    if (!cacheDirs.includes(dir)) cacheDirs.push(dir);
  }
  if (cacheDirs.length && values["no-cache"]) {
    throw Error("Use --cache-dir or --no-cache, not both");
  }
  const project = realpathSync(positionals[1] ?? ".");
  const command = values.command;
  const patterns = values.artifact ?? [];
  if (command !== undefined && values.task !== undefined) throw Error("Use --task or --command, not both");
  if (patterns.length && command === undefined) throw Error("--artifact requires --command");
  if (command !== undefined && (!command.trim() || !patterns.length)) {
    throw Error("--command needs a nonempty command and at least one --artifact glob");
  }
  for (const pattern of patterns) {
    if (!pattern || pattern.startsWith("/") || pattern.startsWith("-") || /(^|\/)\.\.(\/|$)/.test(pattern)) {
      throw Error("Invalid --artifact glob: " + pattern);
    }
  }
  if (command === undefined && (!existsSync(join(project, "gradlew")) || !lstatSync(join(project, "gradlew")).isFile())) {
    throw Error("Expected a Gradle wrapper (gradlew) in " + project);
  }
  const sign = signing(project, values.keystore, values.alias);
  const task = values.task ?? (sign ? "assembleRelease" : "assembleDebug");
  if (command === undefined && !/^:?[a-zA-Z0-9_][\w.-]*(?::[\w.-]+)*$/.test(task)) throw Error("Expected a Gradle task name");
  const output = resolve(values.output ?? join(project, "hemvm-android", randomUUID()));
  if (existsSync(output)) throw Error("Output already exists: " + output);

  const temp = mkdtempSync(join(tmpdir(), "hemvm-android-"));
  let stage: string | undefined;
  try {
    const source = join(temp, "source.tar");
    const archive = join(temp, "artifacts.tar");
    const cache = "hemvm-android-" + createHash("sha256").update(project).digest("hex").slice(0, 16);
    console.error("Android " + (command === undefined ? task : "command") + " on " + context + " using " + sdk + (platform ? " (" + platform + ")" : ""));
    snapshot(project, source, sign?.path);
    const volumes = values["no-cache"] ? [] : [
      "--volume", cache + ":/root/.gradle", "--volume", cache + "-debug:/root/.android",
      ...cacheDirs.flatMap(dir => {
        const suffix = createHash("sha256").update(dir).digest("hex").slice(0, 12);
        return ["--volume", cache + "-dir-" + suffix + ":" + dir];
      }),
    ];
    const buildArgs = command === undefined ? ["gradle", task] : ["command", command, ...patterns];
    await container(context, sdk, platform, ["--workdir", "/workspace", ...volumes],
      "build", buildArgs, createReadStream(source), archive);
    // Stage beside the destination for atomic publication even on external drives.
    mkdirSync(dirname(output), { recursive: true });
    stage = mkdtempSync(join(dirname(output), ".hemvm-android-"));
    const result = join(stage, "result");
    mkdirSync(result);
    execFileSync("tar", ["-xf", archive, "-C", result, "--no-same-owner", "--no-same-permissions"], { env });
    const artifacts: string[] = [];
    for (const path of readdirSync(result, { recursive: true })) {
      const stat = lstatSync(join(result, path));
      if (stat.isDirectory()) continue;
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || !/\.(apk|aab)$/.test(path)) {
        throw Error("Unexpected artifact: " + path);
      }
      artifacts.push(path);
    }
    if (!artifacts.length) throw Error(command === undefined
      ? "No APK or AAB found in build/outputs for " + task
      : "No artifacts matched the --artifact globs");
    if (sign) {
      if (artifacts.length !== 1) throw Error("Signing requires exactly one artifact. Select a module and variant with --task");
      const input = join(result, artifacts[0]);
      const ext = extname(input).slice(1);
      const key = readFileSync(sign.path);
      const passwords = Buffer.from(sign.passwords);
      async function* payload() {
        yield passwords;
        yield key;
        yield* createReadStream(input);
      }
      const signed = join(stage, "signed." + ext);
      await container(context, sdk, platform, [
        "--network", "none", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g", "--workdir", "/tmp",
      ], "sign", [String(key.length), ext, sign.alias], payload(), signed);
      artifacts[0] = artifacts[0].replace(/(-unsigned)?\.(apk|aab)$/, "-signed.$2");
      rmSync(input);
      renameSync(signed, join(result, artifacts[0]));
    }
    renameSync(result, output);
    for (const path of artifacts) console.log(join(output, path));
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error("hemvm android: " + error.message);
    process.exitCode = 1;
  });
}
