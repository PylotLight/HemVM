# Fresh offline SDK container. Only /tmp is writable and it is a tmpfs.
set -euo pipefail
umask 077
IFS= read -r storepass
IFS= read -r keypass
printf '%s\n' "$storepass" > store.pass
printf '%s\n' "$keypass" > key.pass
unset storepass keypass
# Read exactly the key length without buffering bytes from the following APK/AAB.
dd bs=1 count="$1" of=signing.keystore 2>/dev/null
test "$(wc -c < signing.keystore)" -eq "$1"
cat > "input.$2"
test -s "input.$2"

if [ "$2" = apk ]; then
    tools="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS_VERSION"
    "$tools/zipalign" -P 16 -f 4 input.apk aligned.apk >&2
    "$tools/apksigner" sign --ks signing.keystore --ks-key-alias "$3" \
        --ks-pass file:store.pass --key-pass file:key.pass --out signed.apk aligned.apk >&2
    "$tools/apksigner" verify --verbose --print-certs signed.apk >&2
else
    jarsigner -keystore signing.keystore -storepass:file store.pass -keypass:file key.pass \
        -signedjar signed.aab input.aab "$3" >&2
    jarsigner -verify signed.aab >&2
fi
cat "signed.$2"
