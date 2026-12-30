#!/usr/bin/env bash
set -euo pipefail
export CANGXIA_IMAGE=$1 CANGXIA_DEPLOYED_DIGEST=$2
seed=$(mktemp -d)
export CANGXIA_LIBRARY="$seed/blank-library" CANGXIA_CONFIG="$seed/blank-config" CANGXIA_REHEARSAL="$seed/rehearsal" CANGXIA_APPROVED="$seed/approved"
export CANGXIA_UID=$(id -u) CANGXIA_GID=$(id -g) CANGXIA_SOURCE_UID=42 CANGXIA_PORT=19443 CANGXIA_URL=https://127.0.0.1:19443
mkdir "$seed/project"
cp server/compose.yaml feasibility/nas-b/chromium-seccomp.json "$seed/project/"
compose=(docker compose --project-name "cangxia-smoke-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" --project-directory "$seed/project" -f "$seed/project/compose.yaml")
trap '"${compose[@]}" down --timeout 5 >/dev/null 2>&1 || true; sudo rm -rf -- "$seed"' EXIT
for name in blank-library blank-config rehearsal empty old; do mkdir -m 700 "$seed/$name"; done
mkdir "$CANGXIA_LIBRARY/CREATE-NEW-CANGXIA" "$CANGXIA_CONFIG/CREATE-NEW-CANGXIA"
mkdir -p "$CANGXIA_APPROVED"/{sources,manifests,restores}
sudo chown -R "0:$CANGXIA_GID" "$CANGXIA_APPROVED"; sudo chmod -R 750 "$CANGXIA_APPROVED"
"${compose[@]}" config --quiet
up() {
  if ! "${compose[@]}" up -d --pull never --force-recreate --wait --wait-timeout 80; then "${compose[@]}" logs; return 1; fi
}
fixture=/opt/cangxia/tests/server-edition/compose-fixture.mjs
fixture_run() {
  "${compose[@]}" run --rm --no-deps -T -v "$PWD/tests/server-edition:/opt/cangxia/tests/server-edition:ro" --entrypoint node server "$fixture" "$1"
}
refuse() {
  local code=0
  timeout 40s "${compose[@]}" run --rm --no-deps -T server >"$seed/refusal" 2>&1 || code=$?
  cat "$seed/refusal"
  test "$code" = 1
}
up
node tests/server-edition/compose-fixture.mjs empty "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG/identity"
"${compose[@]}" exec -T server node --input-type=module -e '
import fs from "node:fs";import assert from "node:assert/strict";
for(const path of ["/approved","/approved/sources","/approved/restores","/approved/manifests"])
 assert.throws(()=>fs.writeFileSync(path+"/forbidden","test"),e=>e.code==="EROFS"||e.code==="EACCES");
for(const path of ["/rehearsal/targets","/rehearsal/reports"]){fs.writeFileSync(path+"/probe","test");fs.unlinkSync(path+"/probe");}'
"${compose[@]}" down --timeout 20
fixture_run mounted-index
check_upgrade() {
  local version=$1 old_image="ghcr.io/wjh183322/cangxia-server@sha256:$2"
  local db identity_before old_bytes snapshot original launch
  docker pull "$old_image"
  export CANGXIA_LIBRARY="$seed/library-$version" CANGXIA_CONFIG="$seed/config-$version"
  mkdir -m 700 "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG" "$CANGXIA_LIBRARY/CREATE-NEW-CANGXIA" "$CANGXIA_CONFIG/CREATE-NEW-CANGXIA"
  CANGXIA_IMAGE="$old_image" up
  test "$("${compose[@]}" exec -T server node -p 'require("/opt/cangxia/build-info.json").version')" = "$version"
  "${compose[@]}" down --timeout 20
  CANGXIA_IMAGE="$old_image" fixture_run seed
  original="$CANGXIA_LIBRARY/cangxia-server"
  db="$original/library.sqlite"
  identity_before=$(sha256sum "$CANGXIA_CONFIG/identity/"*.json "$CANGXIA_CONFIG/identity/server.crt" "$CANGXIA_CONFIG/identity/library-id" "$original/identity.json")
  local restored="$seed/restore-$version" seal
  mkdir -m 700 "$restored"
  cp -a "$original/media" "$restored/"
  old_bytes=$(sha256sum "$db")
  refuse
  grep -q migration-required "$seed/refusal"
  test "$old_bytes" = "$(sha256sum "$db")"
  test -z "$(ls -A "$original/snapshots")"
  # Only the generated offline fixture approves migration of its own v17 database.
  seal=$(fixture_run upgrade-17)
  [[ "$seal" =~ ^[a-f0-9]{64}$ ]]
  for launch in first restart; do
    echo "Verifying $version migration ($launch)"
    up
    test "$("${compose[@]}" exec -T server node -p 'require("/opt/cangxia/build-info.json").version')" = "$(jq -r .version server/package.json)"
    node tests/server-edition/compose-fixture.mjs populated "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG/identity"
    test "$identity_before" = "$(sha256sum "$CANGXIA_CONFIG/identity/"*.json "$CANGXIA_CONFIG/identity/server.crt" "$CANGXIA_CONFIG/identity/library-id" "$original/identity.json")"
    "${compose[@]}" down --timeout 20
  done
  # The pre-upgrade database still pins the original directory and media identities.
  # The old runtime must verify and rebind a detached copy before serving its files.
  snapshot=("$original"/snapshots/*/manifest.json)
  test "${#snapshot[@]}" = 1
  cp -a "${snapshot[0]%/manifest.json}" "$restored/snapshot"
  echo "Verifying detached restore with $version"
  CANGXIA_LIBRARY="$restored" CANGXIA_IMAGE="$old_image" CANGXIA_RESTORE_SHA256="$seal" fixture_run restore-17
  export CANGXIA_LIBRARY="$restored/recovered"
  CANGXIA_IMAGE="$old_image" up
  node tests/server-edition/compose-fixture.mjs populated "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG/identity"
  "${compose[@]}" down --timeout 20
  echo "Verified migration, restart and separate restore from $version"
}
check_upgrade 0.4.5 ad337586d9d33c45d0f445148eabc446cdfaa0a4d09906e477b8cf76995c0ed1
check_upgrade 0.4.12 de8aefb08258651bc860bb381279de0ee27e8f6024ae6fca88d4cc5cfcd33a1e
export CANGXIA_CONFIG="$seed/config-0.4.12"
export CANGXIA_LIBRARY="$seed/empty"; refuse; test -z "$(ls -A "$seed/empty")"
export CANGXIA_LIBRARY="$seed/old"; fixture_run old
old_bytes=$(sha256sum "$seed/old/cangxia-server/library.sqlite" "$seed/old/cangxia-server/media/fixture.png")
refuse; grep -q migration-required "$seed/refusal"
test "$old_bytes" = "$(sha256sum "$seed/old/cangxia-server/library.sqlite" "$seed/old/cangxia-server/media/fixture.png")"
test -z "$(ls -A "$seed/old/cangxia-server/snapshots")"
fixture_run upgrade
export CANGXIA_LIBRARY="$seed/scoped" CANGXIA_LIBRARY_CHILD=archive CANGXIA_NATIVE_RECYCLE_RELATIVE=native-mirror
export CANGXIA_CONFIG="$seed/scoped-config"
mkdir -m 700 "$CANGXIA_LIBRARY" "$CANGXIA_LIBRARY/archive" "$CANGXIA_LIBRARY/native-mirror" "$CANGXIA_CONFIG"
mkdir "$CANGXIA_LIBRARY/archive/CREATE-NEW-CANGXIA" "$CANGXIA_CONFIG/CREATE-NEW-CANGXIA"
up
node tests/server-edition/compose-fixture.mjs native-roundtrip "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG/identity"
"${compose[@]}" down --timeout 20
unset CANGXIA_LIBRARY_CHILD CANGXIA_NATIVE_RECYCLE_RELATIVE
export CANGXIA_LIBRARY="$seed/handoff" CANGXIA_APPROVED="$seed/cutover-admin" CANGXIA_CONFIG="$seed/import-config" CANGXIA_LIBRARY_CHILD=formal
mkdir -m 700 "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG" "$CANGXIA_APPROVED" "$seed/migration-source"
mkdir -p "$CANGXIA_APPROVED"/{sources,manifests,restores} "$CANGXIA_CONFIG/PREPARE-IMPORTED-CANGXIA"
node tests/server-edition/import-handoff-fixture.mjs "$seed/migration-source" "$CANGXIA_LIBRARY" "$CANGXIA_APPROVED"
sudo chown -R "0:$CANGXIA_GID" "$CANGXIA_APPROVED"; sudo chmod -R u=rwX,g=rX,o= "$CANGXIA_APPROVED"
refuse
"${compose[@]}" run --rm --no-deps -T server prepare-import
up
node tests/server-edition/compose-fixture.mjs populated "$CANGXIA_LIBRARY/formal" "$CANGXIA_CONFIG/identity"
"${compose[@]}" down --timeout 20
export CANGXIA_CONFIG="$seed/config-0.4.12"; refuse
export CANGXIA_LIBRARY="$seed/cutover-copy" CANGXIA_CONFIG="$seed/copy-config"
mkdir -m 700 "$CANGXIA_LIBRARY" "$CANGXIA_CONFIG"; mkdir "$CANGXIA_CONFIG/PREPARE-IMPORTED-CANGXIA"
sudo sed -i 's/existing-import/from-backup/' "$CANGXIA_APPROVED/cutover.json"
"${compose[@]}" run --rm --no-deps -T server prepare-import
up
node tests/server-edition/compose-fixture.mjs populated "$CANGXIA_LIBRARY/formal" "$CANGXIA_CONFIG/identity"
"${compose[@]}" down --timeout 20
unset CANGXIA_LIBRARY_CHILD
export CANGXIA_APPROVED="$seed/approved"
export CANGXIA_CONFIG="$seed/config-0.4.12"
# The browser/native tests run with synthetic inputs in a separate temporary library.
mkdir -m 700 "$seed/browser"
export CANGXIA_LIBRARY="$seed/browser"
# Reuse the existing library identity in this disposable test copy.
cp -a "$seed/library-0.4.12/cangxia-server" "$seed/browser/"
"${compose[@]}" run --rm --no-deps -T -v "$PWD/tests/server-edition:/opt/cangxia/tests/server-edition:ro" \
  -v "$PWD/electron/server-ipc.mjs:/opt/cangxia/electron/server-ipc.mjs:ro" -v "$PWD/node_modules:/opt/cangxia/node_modules:ro" \
  -e CANGXIA_TEST_COVER_PYTHON=/opt/cover-runtime/bin/python --entrypoint node server /opt/cangxia/tests/server-edition/container-smoke.mjs
"${compose[@]}" run --rm --no-deps -T -v "$PWD/tests/server-edition:/opt/cangxia/tests/server-edition:ro" \
  -v "$PWD/node_modules:/opt/cangxia/node_modules:ro" -e CANGXIA_TEST_COVER_PYTHON=/opt/cover-runtime/bin/python \
  --entrypoint node server /opt/cangxia/tests/server-edition/benchmark.mjs 50000
"${compose[@]}" run --rm --no-deps -T -v "$PWD/tests/server-edition:/opt/cangxia/tests/server-edition:ro" \
  -v "$PWD/node_modules:/opt/cangxia/node_modules:ro" --entrypoint node server /opt/cangxia/tests/server-edition/download-batch-benchmark.mjs 50000
