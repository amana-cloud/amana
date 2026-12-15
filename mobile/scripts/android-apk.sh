#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
project_dir=$(pwd)
workspace=$(mktemp -d "${TMPDIR:-/tmp}/amana-apk.XXXXXXXX")
output=
trap 'rm -rf "$workspace"; if [ -n "$output" ]; then rm -f "$output"; fi' EXIT

# The encryption the native clients share (crates/client-crypto), in Rust, built
# for the phones' architectures into the module that binds it: git keeps its
# bindings, not the libraries. Needs Rust's Android targets, cargo-ndk and the NDK.
if [ -z "${ANDROID_NDK_HOME:-}" ] && [ -d "${ANDROID_HOME:-$HOME/Android/Sdk}/ndk" ]; then
  ANDROID_NDK_HOME=$(ls -d "${ANDROID_HOME:-$HOME/Android/Sdk}"/ndk/* | sort -V | tail -n 1)
  export ANDROID_NDK_HOME
fi
(cd modules/amana-crypto && ../../node_modules/.bin/ubrn build android --config ubrn.config.yaml --release)

# Prebuild rewrites package.json and may regenerate android/. Run it in a
# disposable copy so building an APK preserves local native and JS changes.
git ls-files --cached --others --exclude-standard -z -- . > "$workspace/files"
mkdir "$workspace/mobile"
rsync -a --from0 --files-from="$workspace/files" ./ "$workspace/mobile/"
rsync -a modules/amana-crypto/android/src/main/jniLibs/ "$workspace/mobile/modules/amana-crypto/android/src/main/jniLibs/"
for env_file in .env .env.local .env.production .env.production.local; do
  if [ -f "$env_file" ]; then cp "$env_file" "$workspace/mobile/"; fi
done
cd "$workspace/mobile"
bun install --frozen-lockfile
export NODE_ENV=production
export AMANA_ANDROID_LOCAL_PREVIEW=1
bun expo prebuild --platform android --no-install
cd android
./gradlew :app:assembleRelease \
  -PreactNativeArchitectures=arm64-v8a,x86_64 \
  -Pandroid.enableMinifyInReleaseBuilds=false "$@"
mkdir -p "$project_dir/dist"
output=$(mktemp "$project_dir/dist/.amana-preview.XXXXXXXX")
cp app/build/outputs/apk/release/app-release.apk "$output"
mv -f "$output" "$project_dir/dist/amana-preview.apk"
echo "Built $project_dir/dist/amana-preview.apk"
