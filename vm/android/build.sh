# Run inside the SDK image. Reserve stdout for the artifact archive.
set -euo pipefail
tar -xf -
sh ./gradlew --no-daemon --console=plain "$1" </dev/null >&2
find . -type f -path '*/build/outputs/*' \( -name '*.apk' -o -name '*.aab' \) -print0 |
    tar -cf - --null -T -
