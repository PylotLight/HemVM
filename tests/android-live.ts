// Opt-in integration check. Requires a running Docker context with amd64 support.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const context = Bun.argv[2];
if (!context) throw Error("usage: bun tests/android-live.ts DOCKER_CONTEXT");
const dir = mkdtempSync(join(tmpdir(), "hemvm-android-live-"));
const app = join(dir, "app");
const cli = resolve(import.meta.dir, "../bin/hemvm");

try {
  // Create a real Gradle wrapper and throwaway signing key without a host JDK.
  const fixture = execFileSync("docker", [
    "--context", context, "run", "--rm", "--entrypoint", "bash", "gradle:8.13-jdk21", "-ec", `
      cd "$(mktemp -d)"
      mkdir app
      cd app
      touch settings.gradle
      gradle --offline --no-daemon wrapper >&2
      cd ..
      keytool -genkeypair -keystore test.p12 -alias upload -keyalg RSA -validity 2 \\
        -storepass disposable -keypass disposable -dname CN=HemVM-Test >&2
      tar -cf - app/gradlew app/gradle test.p12
    `,
  ], { stdio: ["ignore", "pipe", "inherit"] });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: fixture });
  writeFileSync(join(app, "settings.gradle"), `
    pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
    dependencyResolutionManagement { repositories { google(); mavenCentral() } }
    rootProject.name = 'smoke'
  `);
  writeFileSync(join(app, "build.gradle"), `
    plugins { id 'com.android.application' version '8.13.2' }
    android {
      namespace 'org.hemvm.smoke'
      compileSdk 36
      buildToolsVersion '36.0.0'
      defaultConfig { minSdk 26; targetSdk 36; versionCode 1; versionName '1' }
    }
  `);
  mkdirSync(join(app, "src/main"), { recursive: true });
  writeFileSync(join(app, "src/main/AndroidManifest.xml"), `
    <manifest xmlns:android="http://schemas.android.com/apk/res/android">
      <application android:hasCode="false" android:label="HemVM" />
    </manifest>
  `);
  for (const [task, ext] of [["assembleRelease", "apk"], ["bundleRelease", "aab"]]) {
    const path = execFileSync(cli, [
      "android", "build", app, "--context", context, "--no-cache", "--task", task,
      "--keystore", join(dir, "test.p12"), "--alias", "upload",
    ], {
      env: { ...process.env, HEMVM_ANDROID_STORE_PASSWORD: "disposable", HEMVM_ANDROID_KEY_PASSWORD: "disposable" },
      encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    }).trim();
    if (!path.endsWith("-signed." + ext)) throw Error("Unexpected path " + path);
    // Check the published file independently of the signing container.
    const cert = execFileSync("docker", [
      "--context", context, "run", "--rm", "-i", "--network", "none", "--platform", "linux/amd64",
      "--entrypoint", "bash", "ghcr.io/cirruslabs/android-sdk:36", "-ec", `
        cat >/tmp/artifact
        if [ "$1" = apk ]; then
          "$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS_VERSION/apksigner" verify --print-certs /tmp/artifact
        else
          jarsigner -verify /tmp/artifact
          keytool -printcert -jarfile /tmp/artifact
        fi
      `, "verify", ext,
    ], { input: readFileSync(path), encoding: "utf8" });
    if (!cert.includes("HemVM-Test")) throw Error("Missing test certificate for " + task);
    console.log(task + " passed");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
