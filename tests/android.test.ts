import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const work: string[] = [];
afterEach(() => {
  for (const dir of work.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// Execute the actual container scripts in separate scratch directories. Replace
// Docker and the Android binaries, but use real pipes, tar and filesystem IO.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "android-test-"));
  work.push(dir);
  const project = join(dir, "my app");
  const output = join(dir, "artifacts");
  const keystore = join(dir, "release.jks");
  const flags = ["--keystore", keystore, "--alias", "test"];
  mkdirSync(join(project, "app/build/outputs"), { recursive: true });
  writeFileSync(join(project, "app/build/outputs/stale.apk"), "old");
  writeFileSync(join(project, "source file"), "new");
  for (const file of ["local.properties", ".env", "key.properties", "debug.jks"]) {
    writeFileSync(join(project, file), "secret");
  }
  writeFileSync(keystore, "binary\0key");
  symlinkSync(keystore, join(project, "link"));
  writeFileSync(join(project, "gradlew"), `set -eu
test "$1" = --no-daemon
test "$2" = --console=plain
for file in local.properties .env key.properties debug.jks link app/build; do
    test ! -e "$file"
done
echo "Gradle $3"
out='app/build/outputs/my variant'
mkdir -p "$out"
case "$3" in
    assembleDebug) cp 'source file' "$out/app-debug.apk";;
    assembleRelease) cp 'source file' "$out/app-unsigned.apk";;
    :app:bundleRelease) cp 'source file' "$out/app.aab";;
    multiple) echo a > "$out/a.apk"; echo b > "$out/b.apk";;
    broken) exit 11;;
esac
`);
  const executable = (name: string, body: string) => {
    writeFileSync(join(dir, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o755 });
  };
  executable("docker", `
test -z "\${HEMVM_ANDROID_KEY_PASSWORD-}\${HEMVM_ANDROID_STORE_PASSWORD-}"
test "$1 $2 $3" = "--context android run"
echo "$@" >> "$FIXTURE/docker.log"
while [ "$1" != -c ]; do shift; done
mkdir "$FIXTURE/$3"
cd "$FIXTURE/$3"
export ANDROID_HOME="$FIXTURE" ANDROID_BUILD_TOOLS_VERSION=test
exec bash "$@"
`);
  mkdirSync(join(dir, "build-tools/test"), { recursive: true });
  const check = `
test "$(cat store.pass)" = 'store secret'
test "$(cat key.pass)" = 'key secret'
cmp signing.keystore "$FIXTURE/release.jks"
test ! -f gradlew
`;
  executable("build-tools/test/zipalign", 'cp input.apk aligned.apk');
  executable("build-tools/test/apksigner", check + `
case "$1" in
    sign) cat aligned.apk > signed.apk; printf signed >> signed.apk;;
    verify) test -s signed.apk && test -z "\${FAIL_VERIFY-}";;
esac
`);
  executable("jarsigner", check + `
if [ "$1" = -verify ]; then test -s signed.aab
else cat input.aab > signed.aab; printf signed >> signed.aab; fi
`);
  function run(args: string[] = [], extra: Record<string, string> = {}) {
    const command = process.env.ANDROID_TEST_CLI
      ? [resolve(process.env.ANDROID_TEST_CLI), "-p", "android", "android"]
      : ["bun", resolve(import.meta.dir, "../vm/android.ts"), "--context", "android"];
    const result = Bun.spawnSync([...command, "build", project, "--output", output, ...args], {
      env: {
        ...process.env, PATH: dir + ":" + process.env.PATH, FIXTURE: dir,
        HEMVM_ANDROID_STORE_PASSWORD: "store secret", HEMVM_ANDROID_KEY_PASSWORD: "key secret", ...extra,
      },
    });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  }
  return { dir, project, output, run, flags };
}

test("debug job stages clean sources and returns fresh nested artifacts", () => {
  const { dir, output, run, project } = fixture();
  const result = run();
  expect(result.stderr).toContain("Gradle assembleDebug");
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toBe(join(output, "app/build/outputs/my variant/app-debug.apk"));
  expect(readFileSync(result.stdout.trim(), "utf8")).toBe("new");
  expect(readFileSync(join(project, "app/build/outputs/stale.apk"), "utf8")).toBe("old");
  expect(readFileSync(join(dir, "docker.log"), "utf8")).toContain(":/root/.gradle");
  expect(run().stderr).toContain("Output already exists");
});

test("disposable job streams a binary artifact without mounting caches", () => {
  const { dir, run, flags, project } = fixture();
  const bytes = randomBytes(2 * 1024 * 1024);
  writeFileSync(join(project, "source file"), bytes);
  const result = run([...flags, "--no-cache"]);
  expect(result.code, result.stderr).toBe(0);
  expect(readFileSync(result.stdout.trim()).equals(Buffer.concat([bytes, Buffer.from("signed")]))).toBe(true);
  expect(readFileSync(join(dir, "docker.log"), "utf8")).not.toContain("--volume");
});

test("unsigned jobs return every artifact", () => {
  const { run } = fixture();
  const result = run(["--task", "multiple"]);
  expect(result.code, result.stderr).toBe(0);
  const files = result.stdout.trim().split("\n");
  expect(files.map(file => readFileSync(file, "utf8").trim()).sort()).toEqual(["a", "b"]);
});

for (const ext of ["apk", "aab"]) {
  test("offline " + ext + " signing consumes only the selected artifact and key", () => {
    const { dir, run, flags } = fixture();
    if (ext === "aab") flags.push("--task", ":app:bundleRelease");
    const result = run(flags);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout.trim().endsWith("app-signed." + ext)).toBe(true);
    expect(readFileSync(result.stdout.trim(), "utf8")).toBe("newsigned");
    const log = readFileSync(join(dir, "docker.log"), "utf8");
    expect(log).toContain("--network none --read-only --tmpfs");
    expect(log + result.stderr).not.toContain("store secret");
    expect(log + result.stderr).not.toContain("key secret");
  });
}

test("script job runs a command, collects globbed artifacts and signs offline", () => {
  const { run, flags, output, project } = fixture();
  rmSync(join(project, "gradlew"));
  const result = run([...flags, "--command",
    "mkdir -p apps/android/build/apk && cp 'source file' apps/android/build/apk/aligned.apk",
    "--artifact", "apps/android/build/apk/*.apk"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(join(output, "apps/android/build/apk/aligned-signed.apk"));
  expect(readFileSync(result.stdout.trim(), "utf8")).toBe("newsigned");
});

test("script jobs validate mode flags before starting Docker", () => {
  const { dir, run } = fixture();
  expect(run(["--command", "true", "--task", "assembleDebug"]).code).not.toBe(0);
  expect(run(["--command", "true"]).code).not.toBe(0);
  expect(run(["--artifact", "*.apk"]).code).not.toBe(0);
  expect(run(["--command", "true", "--artifact", "../x.apk"]).code).not.toBe(0);
  expect(run(["--command", "  ", "--artifact", "*.apk"]).code).not.toBe(0);
  expect(existsSync(join(dir, "docker.log"))).toBe(false);
});

test("broken script job does not start signer or publish results", () => {
  const { dir, run, flags, output } = fixture();
  const result = run([...flags, "--command", "exit 3", "--artifact", "apps/android/build/apk/*.apk"]);
  expect(result.code).not.toBe(0);
  expect(existsSync(join(dir, "sign"))).toBe(false);
  expect(existsSync(output)).toBe(false);
});

test("reject unsafe input before starting Docker", () => {
  const { dir, run, flags, project } = fixture();
  expect(run(flags, { HEMVM_ANDROID_STORE_PASSWORD: "" }).code).not.toBe(0);
  expect(run(["--keystore", join(project, "debug.jks"), "--alias", "upload"]).code).not.toBe(0);
  expect(run(["--task", "assembleDebug; echo bad"]).code).not.toBe(0);
  expect(existsSync(join(dir, "docker.log"))).toBe(false);
});

for (const task of ["broken", "empty", "multiple"]) {
  test(task + " build does not start signer or publish results", () => {
    const { dir, run, flags, output } = fixture();
    expect(run([...flags, "--task", task]).code).not.toBe(0);
    expect(existsSync(join(dir, "sign"))).toBe(false);
    expect(existsSync(output)).toBe(false);
  });
}

test("failed signature verification publishes nothing", () => {
  const { dir, run, flags, output } = fixture();
  expect(run(flags, { FAIL_VERIFY: "yes" }).code).not.toBe(0);
  expect(existsSync(join(dir, "sign/signed.apk"))).toBe(true);
  expect(existsSync(output)).toBe(false);
});

test("default image uses linux/amd64; custom image omits --platform unless requested", () => {
  const calls = (dir: string) =>
    readFileSync(join(dir, "docker.log"), "utf8").split(/^--context android run /m).slice(1);

  const { dir, run, flags } = fixture();
  const def = run(flags);
  expect(def.code, def.stderr).toBe(0);
  const defCalls = calls(dir);
  expect(defCalls).toHaveLength(2);
  for (const call of defCalls) expect(call.split(" -c ")[0]).toContain("--platform linux/amd64");

  const custom = fixture();
  const nativeRun = custom.run([...custom.flags, "--image", "my-arm64-sdk:local"]);
  expect(nativeRun.code, nativeRun.stderr).toBe(0);
  const customCalls = calls(custom.dir);
  expect(customCalls).toHaveLength(2);
  for (const call of customCalls) expect(call.split(" -c ")[0]).not.toContain("--platform");

  const explicit = fixture();
  const expRun = explicit.run([...explicit.flags, "--image", "my-arm64-sdk:local", "--platform", "linux/arm64"]);
  expect(expRun.code, expRun.stderr).toBe(0);
  const expCalls = calls(explicit.dir);
  expect(expCalls).toHaveLength(2);
  for (const call of expCalls) expect(call.split(" -c ")[0]).toContain("--platform linux/arm64");
});

test("cache-dir mounts project-scoped volumes and validates paths", () => {
  const { dir, run } = fixture();
  const ok = run(["--cache-dir", "/root/.blood", "--cache-dir", "/root/.cache/"]);
  expect(ok.code, ok.stderr).toBe(0);
  const log = readFileSync(join(dir, "docker.log"), "utf8");
  expect(log).toMatch(/hemvm-android-[0-9a-f]{16}-dir-[0-9a-f]{12}:\/root\/\.blood/);
  expect(log).toMatch(/hemvm-android-[0-9a-f]{16}-dir-[0-9a-f]{12}:\/root\/\.cache\b/);

  const bad = fixture();
  for (const args of [
    ["--platform", "-bad"],
    ["--platform", "linux"],
    ["--cache-dir", "relative/path"],
    ["--cache-dir", "/"],
    ["--cache-dir", "/workspace"],
    ["--cache-dir", "/workspace/sub"],
    ["--cache-dir", "/tmp"],
    ["--cache-dir", "/root/../etc"],
    ["--cache-dir", "/root/.blood:ro"],
    ["--cache-dir", "/root/.blood", "--no-cache"],
  ]) {
    expect(bad.run(args).code).not.toBe(0);
  }
  expect(existsSync(join(bad.dir, "docker.log"))).toBe(false);
});
