# Run inside the SDK image. Reserve stdout for the artifact archive.
# Args: gradle TASK | command COMMAND [ARTIFACT-PATTERN...]
set -euo pipefail
tar -xf -
if [ "$1" = gradle ]; then
    sh ./gradlew --no-daemon --console=plain "$2" </dev/null >&2
    find . -type f -path '*/build/outputs/*' \( -name '*.apk' -o -name '*.aab' \) -print0 |
        tar -cf - --null -T -
else
    command=$2
    shift 2
    bash -ec "$command" </dev/null >&2
    for pattern in "$@"; do find . -type f -path "./$pattern" -print0; done |
        tar -cf - --null -T -
fi
