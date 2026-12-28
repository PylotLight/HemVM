"""Offline SDK lifecycle on a disposable filesystem. Pass a built hemvm."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def proof(root, cli):
    repo = root / "mirror"
    env = {"HOME": str(root), "PATH": os.environ["PATH"], "THORN_REGISTRY_URL": str(repo)}
    for subdir in ("probe", ".index"):
        (repo / subdir).mkdir(parents=True)
    (repo / ".index/probe.json").write_text('{"versions":["2.0.0","1.0.0"]}')
    (repo / "probe/package.json").write_text('{"description":"offline fixture"}')
    (repo / "probe/default.js").write_text(r"""
export default thorn.build({
  name: "probe", version: thorn.version,
  script: `mkdir -p "$out/bin"
           printf '#!/bin/sh\\necho ${thorn.version}\\n' > "$out/bin/probe"
           chmod +x "$out/bin/probe"`,
})
""")
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo, env=env, text=True).strip()

    git("init", "-q")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture")

    def pkg(*args, store="cold", ok=True):
        result = subprocess.run([cli, "pkg", "--offline", "--home", root / store,
                                 "--bin", root / (store + "-bin"), *args],
                                cwd=root, env=env, capture_output=True, text=True)
        assert (result.returncode == 0) == ok, (args, result.stdout, result.stderr)
        return result.stdout.strip()

    def active(version):
        assert pkg("list") == "probe@" + version
        assert subprocess.check_output([root / "cold-bin/probe"], text=True).strip() == version

    assert pkg("refresh", store="warm") == git("rev-parse", "HEAD")
    assert "probe" in pkg("info", "probe", "--registry", repo)
    assert "No packages" in pkg("list")
    pkg("gc", "--apply", "--home=", ok=False)
    pkg("refresh", "--registry", "--offline", ok=False)
    pkg("rollback", ok=False)
    pkg("refresh")
    pkg("sync", root, "--platform", "linux-arm64", ok=False)
    cache = root / "cache"
    for version in ("1.0.0", "2.0.0"):
        project = root / version
        project.mkdir()
        (project / "project.js").write_text(f'export default thorn.import("probe@{version}")\n')
        pkg("sync", project, ok=False)
        assert json.loads(pkg("lock", project, store="warm"))["created"]
        assert not json.loads(pkg("lock", project, store="warm"))["changed"]
        digest = json.loads(pkg("pack", project, cache, store="warm"))["digest"]
        index = cache / (digest + ".json")
        blob = cache / (json.loads(index.read_text())["records"][-1]["blob"] + ".tar.zst")
        original = blob.read_bytes()
        blob.unlink()
        pkg("restore", cache, digest, ok=False)
        blob.write_bytes(b"damaged")
        pkg("restore", cache, digest, ok=False)
        blob.write_bytes(original)
        pkg("restore", cache, "0" * 64, ok=False)
        if version == "2.0.0":
            active("1.0.0")
        assert json.loads(pkg("restore", cache, digest))["added"] == 1
        assert json.loads(pkg("build", project))["built"] == 0
        pkg("sync", project)
        active(version)
    pkg("sync", project)  # Identical output must preserve the predecessor.
    orphan = root / "cold/sources" / ("a" * 64)
    orphan.write_bytes(b"unreferenced")
    assert json.loads(pkg("gc")) and orphan.exists()
    assert json.loads(pkg("gc", "--apply")) and not orphan.exists()
    assert not json.loads(pkg("gc", "--apply"))
    pkg("rollback")
    active("1.0.0")
    pkg("uninstall", "probe")
    assert "No packages" in pkg("list")
    pkg("rollback")
    active("1.0.0")
    print("PASS mirror + locked A/B offline cache + corruption + sync + GC + rollback + last removal")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        proof(Path(tmp).resolve(), Path(sys.argv[1]).resolve())
