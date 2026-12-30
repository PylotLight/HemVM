#!/usr/bin/env bash
# Package existing signed deployments. Neither private keys nor SDK caches are inputs.
set -euo pipefail
source_dir=${1:?usage: split-seeds.sh CACHE/vVERSION NEW_DIRECTORY}
out=${2:?missing new directory}
root=$(cd "$(dirname "$0")/.." && pwd)
pin() { awk -F'"' -v key="$1" '$1=="const "key": str = "{print $2}' "$root/cli/managed.blood"; }
version=$(pin HEMLIN_RELEASE_VERSION)
prefix=hemlin-os-$version
seeds=$prefix-thorn-seeds
mkdir -m 700 "$out"
out=$(cd "$out" && pwd)
cd "$source_dir"
export COPYFILE_DISABLE=1 LC_ALL=C
for preset in runtime reference; do
    generation=$(pin "HEMLIN_$(echo "$preset" | tr a-z A-Z)_GEN_SHA256")
    directory=$seeds/$preset-seed
    test "$(shasum -a 256 release.der | cut -d' ' -f1)" = "$(pin HEMLIN_RELEASE_DER_SHA256)"
    "$root/bin/hemvm" native verify-bootstrap "$prefix-aarch64-bootstrap" "$directory" release.der "$(pin HEMLIN_MANIFEST_SHA256)" "$generation"
    archive=$prefix-$preset-seed.tar.zst
    # Only include blobs explicitly named in the pinned signed lock.
    bun -e 'const dir=process.argv[1]; const lock=await Bun.file(dir+"/deployment.lock").json();
      for(const f of ["deployment.lock","deployment.sig",...new Set(lock.Packages.flatMap(p=>p.Files.map(f=>f.SHA256)))]){
        if(!require("fs").lstatSync(dir+"/"+f).isFile()) throw Error("Expected regular file");
        console.log(dir+"/"+f);
      }' "$directory" | tar -cf - -T - | zstd -q -3 -c > "$out/$archive"
    (cd "$out" && shasum -a 256 "$archive")
done
