#!/usr/bin/env bash
# Rebuild an execution host from a newly pinned runner guest image. Run as root
# on the node host (through the reviewed task-admin helper). The host's config,
# credentials and the co-located orchestrator's identity are reused from the
# staging directory; only the image and the Codex fence digest change.
#
#   rebuild-exec-host.sh <image-fingerprint>
#
# Environment, all required (the same script serves every node; there are no
# node defaults, so a rebuild never silently takes another node's name or the
# pilot's 16 slots):
#   EXEC_VM          LXD instance name            (e.g. qorpera-exec-node02)
#   EXEC_PROJECT     LXD project                  (e.g. qn25b2)
#   EXEC_PACKAGE     built shared-execution package directory
#   EXEC_STAGING     root-only config staging dir with shared-execution.env,
#                    runner-orchestrator.env, credentials/
#   EXEC_SLOTS       slot count (the node's sized value, e.g. 2 or 4); the staged
#                    shared-execution.env must say the same
#                    (QORPERA_SHARED_EXECUTION_SLOTS), or the script refuses
# Optional:
#   EXEC_RUNTIME_BUNDLE_SHA256  declare the re-registered orchestrator's runtime
#                    bundle (rolling updates; needs migration 20260928182000).
#                    Unset: the orchestrator claims runs of any bundle. Once
#                    20260928182000 is live, re-registration clears an earlier
#                    declaration. Only a registered bundle can be declared, and
#                    a bundle is registered by its activation: a rebuild before
#                    the activation leaves it unset, and the operator declares
#                    the orchestrator after the activation, while the node is
#                    still switched off (RUNTIME-ROLLING-UPDATE.md). It is
#                    declared last, once the host is set up.
#   (The two flags below take 1 or nothing; any other value is refused.)
#   EXEC_CLEAR_PARKED=1  end parked warm hosts (a warm conversation's host waiting
#                    for its next run) once the orchestrator is stopped, instead of
#                    waiting out the warm window (rolling updates). A run in flight
#                    (a runner unit or an active journal) still refuses the rebuild.
#   EXEC_START_ORCHESTRATOR=1  start the orchestrator once the host is healthy and
#                    declared, and exit 1 unless it is still running a few seconds
#                    later. For a node that takes no runs (rolling updates: the node's
#                    runs switch is off) it reports heartbeats and claims nothing until
#                    the node takes runs again. Unset: it is left stopped, as for a
#                    paused cut. Never with EXEC_FRESH (a new host stays stopped until
#                    it is enrolled).
#   EXEC_PREFLIGHT_ONLY=1  check the inputs, change nothing, exit
#   EXEC_FRESH=1     set only by create-exec-host.sh: the host was just created
#                    from this image and never started, so there is nothing to
#                    stop, check or rebuild. The script checks that the VM is
#                    stopped, from this image and without identity devices; it
#                    cannot tell that it never ran, so never set it by hand.
# The orchestrator inside the host is left stopped (unless EXEC_START_ORCHESTRATOR=1): start
# it when the cut is live.
# `lxc rebuild` replaces the root disk only: the instance keeps its devices,
# the Compute Identity devices (identity-<uuid>) the login gateway attached
# included. The script refuses to finish if one went missing.
set -euo pipefail

FINGERPRINT="${1:-}"
if [[ ! ${FINGERPRINT} =~ ^[0-9a-f]{64}$ ]]; then
	echo "usage: $0 <image-fingerprint-sha256>" >&2
	exit 1
fi
if [[ ${EUID} -ne 0 ]]; then
	echo "Run as root on the node host." >&2
	exit 1
fi
for name in EXEC_VM EXEC_PROJECT EXEC_PACKAGE EXEC_STAGING EXEC_SLOTS; do
	[[ -n ${!name:-} ]] || { echo "${name} is required (no node defaults)." >&2; exit 1; }
done
VM="${EXEC_VM}"
PROJECT="${EXEC_PROJECT}"
PACKAGE="${EXEC_PACKAGE}"
STAGING="${EXEC_STAGING}"
SLOTS="${EXEC_SLOTS}"
BUNDLE="${EXEC_RUNTIME_BUNDLE_SHA256:-}"
BUNDLE_DIR="${EXEC_RUNTIME_BUNDLE_DIR:-}"
BUNDLE_MANIFEST_SHA256="${EXEC_RUNTIME_BUNDLE_MANIFEST_SHA256:-}"
BUNDLE_ARCHIVE="${EXEC_RUNTIME_BUNDLE_ARCHIVE:-}"
BUNDLE_ARCHIVE_SHA256="${EXEC_RUNTIME_BUNDLE_ARCHIVE_SHA256:-}"
BUNDLE_SNAPSHOT=""
for name in VM PROJECT; do
	[[ ${!name} =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$ ]] || { echo "EXEC_${name} is not an LXD name." >&2; exit 1; }
done
FRESH="${EXEC_FRESH:-}"
if [[ ! ${SLOTS} =~ ^[1-9][0-9]{0,2}$ ]] || ((SLOTS > 128)); then
	echo "EXEC_SLOTS must be 1-128." >&2
	exit 1
fi
for name in EXEC_CLEAR_PARKED EXEC_START_ORCHESTRATOR; do
	[[ -z ${!name:-} || ${!name} == 1 ]] || { echo "${name} must be 1 or unset." >&2; exit 1; }
done
if [[ -n ${FRESH} && -n ${EXEC_START_ORCHESTRATOR:-} ]]; then
	echo "EXEC_START_ORCHESTRATOR is never for a new host: it stays stopped until it is enrolled." >&2
	exit 1
fi
if [[ -n ${BUNDLE} && ! ${BUNDLE} =~ ^[0-9a-f]{64}$ ]]; then
	echo "EXEC_RUNTIME_BUNDLE_SHA256 must be a sha256." >&2
	exit 1
fi
if [[ -n ${BUNDLE_DIR} && -n ${BUNDLE_ARCHIVE} ]]; then
	echo "Cannot set both EXEC_RUNTIME_BUNDLE_DIR and EXEC_RUNTIME_BUNDLE_ARCHIVE." >&2
	exit 1
fi
if [[ -n ${BUNDLE_MANIFEST_SHA256} && -z ${BUNDLE_DIR} ]]; then
	echo "EXEC_RUNTIME_BUNDLE_MANIFEST_SHA256 requires EXEC_RUNTIME_BUNDLE_DIR." >&2
	exit 1
fi
if [[ -n ${BUNDLE_ARCHIVE_SHA256} && -z ${BUNDLE_ARCHIVE} ]]; then
	echo "EXEC_RUNTIME_BUNDLE_ARCHIVE_SHA256 requires EXEC_RUNTIME_BUNDLE_ARCHIVE." >&2
	exit 1
fi
if [[ -n ${BUNDLE_ARCHIVE} ]]; then
	if [[ ! ${BUNDLE_ARCHIVE_SHA256} =~ ^[0-9a-f]{64}$ ]]; then
		echo "EXEC_RUNTIME_BUNDLE_ARCHIVE requires a 64-hex EXEC_RUNTIME_BUNDLE_ARCHIVE_SHA256 pin." >&2
		exit 1
	fi
	if [[ ${BUNDLE_ARCHIVE} != /* || ${BUNDLE_ARCHIVE} == *".."* || ! -f ${BUNDLE_ARCHIVE} || -L ${BUNDLE_ARCHIVE} ]]; then
		echo "EXEC_RUNTIME_BUNDLE_ARCHIVE must be an absolute non-symlink file." >&2
		exit 1
	fi
	BUNDLE_SNAPSHOT=$(mktemp -d)
	chmod 0700 "${BUNDLE_SNAPSHOT}"
	trap 'rm -rf -- "${BUNDLE_SNAPSHOT}"' EXIT
	python3 - "${BUNDLE_ARCHIVE}" "${BUNDLE_ARCHIVE_SHA256}" "${BUNDLE}" "${BUNDLE_SNAPSHOT}" <<'PY'
import gzip, hashlib, io, json, os, stat, sys, tarfile
archive_path, expected_archive_sha, expected_bundle, snapshot_dir = sys.argv[1:5]
expected_files = [
    "qorpera-ephemeral-runner.mjs",
    "qorpera-native-provider-host.mjs",
    "qorpera-identity-recovery-restore.mjs",
    "qorpera-native-isolation-child.mjs",
    "qorpera-lxd-runner-bootstrap.mjs",
    "qorpera-lxd-native-login-bootstrap.mjs",
    "qorpera-claude-home-shell.mjs",
]
expected_entries = sorted(["manifest.json", *expected_files])
pinned_files = {"qorpera-native-provider-host.mjs"}
expected_uid = os.geteuid()
max_bytes = 64 * 1024 * 1024

def is_sha64(value):
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)

if os.path.realpath(archive_path) != os.path.normpath(archive_path):
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE must not contain symlinked path components.")

flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
try:
    fd = os.open(archive_path, flags)
except OSError as err:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE unsafe file: {err}")
try:
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != expected_uid or (st.st_mode & 0o022) != 0:
        sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE has unsafe ownership or permissions.")
    if st.st_size < 1 or st.st_size > max_bytes:
        sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE exceeds allowed archive size.")
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE exceeds allowed archive size.")
        chunks.append(chunk)
    raw = b"".join(chunks)
finally:
    os.close(fd)

if hashlib.sha256(raw).hexdigest() != expected_archive_sha:
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE does not match EXEC_RUNTIME_BUNDLE_ARCHIVE_SHA256.")

class BoundedStream:
    def __init__(self, inner, limit):
        self.inner = inner
        self.limit = limit
        self.seen = 0
    def read(self, n=-1):
        if n is None or n < 0:
            n = 65536
        data = self.inner.read(n)
        self.seen += len(data)
        if self.seen > self.limit:
            sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE exceeds uncompressed size limit.")
        return data

extracted = {}
try:
    with gzip.GzipFile(fileobj=io.BytesIO(raw), mode="rb") as gz:
        bounded = BoundedStream(gz, max_bytes)
        with tarfile.open(fileobj=bounded, mode="r|") as tf:
            for member in tf:
                if not member.isfile():
                    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE non-regular member: {member.name}")
                name = member.name
                if not name or "/" in name or "\\" in name or ".." in name or name not in expected_entries or name in extracted:
                    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE unexpected or duplicate member: {name}")
                if member.size < 1 or member.size > max_bytes:
                    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE invalid member size: {name}")
                handle = tf.extractfile(member)
                if handle is None:
                    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE unreadable member: {name}")
                data = handle.read(member.size + 1)
                if len(data) != member.size:
                    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE size mismatch for member: {name}")
                extracted[name] = data
except SystemExit:
    raise
except Exception as err:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE is not a valid tar.gz archive: {err}")

if sorted(extracted.keys()) != expected_entries:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE must contain exact expected files (found {sorted(extracted.keys())}).")

try:
    manifest = json.loads(extracted["manifest.json"].decode("utf-8"))
except Exception as err:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE manifest.json is not valid JSON: {err}")
if not isinstance(manifest, dict):
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE manifest.json must be a JSON object.")
if manifest.get("schema") != "qorpera.runtime-bundle-layer/v1":
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE has an invalid manifest schema.")
bundle_sha = manifest.get("runtimeBundleSha256")
if not is_sha64(bundle_sha):
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE has an invalid runtimeBundleSha256.")
if expected_bundle and bundle_sha != expected_bundle:
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE bundle sha256 does not match EXEC_RUNTIME_BUNDLE_SHA256.")
artifacts = manifest.get("artifacts")
if not isinstance(artifacts, list) or len(artifacts) != len(expected_files):
    sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE artifacts list is invalid.")
by_name = {}
for item in artifacts:
    if not isinstance(item, dict):
        sys.exit("EXEC_RUNTIME_BUNDLE_ARCHIVE artifact entry must be an object.")
    name = item.get("file")
    if not isinstance(name, str) or name not in expected_files or name in by_name:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE unexpected or duplicate artifact: {name}")
    size = item.get("bytes")
    digest = item.get("sha256")
    if not isinstance(size, int) or isinstance(size, bool) or size < 1 or not is_sha64(digest):
        sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE invalid metadata for artifact: {name}")
    by_name[name] = (size, digest)

bundle_pin_bytes = bundle_sha.encode("ascii")
for name in expected_files:
    size, digest = by_name[name]
    data = extracted[name]
    actual_digest = hashlib.sha256(data).hexdigest()
    if len(data) != size or actual_digest != digest:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE digest mismatch for {name}")
    if name in pinned_files and bundle_pin_bytes not in data:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_ARCHIVE compiled artifact {name} does not embed runtimeBundleSha256.")
    out_fd = os.open(os.path.join(snapshot_dir, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(out_fd, "wb") as out_handle:
        out_handle.write(data)
    sha_fd = os.open(os.path.join(snapshot_dir, f"{name}.sha256"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(sha_fd, "w", encoding="ascii") as sha_handle:
        sha_handle.write(f"{actual_digest}\n")
PY
fi
if [[ -n ${BUNDLE_DIR} ]]; then
	if [[ ! ${BUNDLE_MANIFEST_SHA256} =~ ^[0-9a-f]{64}$ ]]; then
		echo "EXEC_RUNTIME_BUNDLE_DIR requires a 64-hex EXEC_RUNTIME_BUNDLE_MANIFEST_SHA256 pin." >&2
		exit 1
	fi
	if [[ ${BUNDLE_DIR} != /* || ${BUNDLE_DIR} == *".."* || ! -d ${BUNDLE_DIR} || -L ${BUNDLE_DIR} ]]; then
		echo "EXEC_RUNTIME_BUNDLE_DIR must be an absolute non-symlink directory." >&2
		exit 1
	fi
	BUNDLE_SNAPSHOT=$(mktemp -d)
	chmod 0700 "${BUNDLE_SNAPSHOT}"
	trap 'rm -rf -- "${BUNDLE_SNAPSHOT}"' EXIT
	python3 - "${BUNDLE_DIR}" "${BUNDLE_MANIFEST_SHA256}" "${BUNDLE}" "${BUNDLE_SNAPSHOT}" <<'PY'
import hashlib, json, os, stat, sys
directory, expected_manifest_sha, expected_bundle, snapshot_dir = sys.argv[1:5]
expected_files = [
    "qorpera-ephemeral-runner.mjs",
    "qorpera-native-provider-host.mjs",
    "qorpera-identity-recovery-restore.mjs",
    "qorpera-native-isolation-child.mjs",
    "qorpera-lxd-runner-bootstrap.mjs",
    "qorpera-lxd-native-login-bootstrap.mjs",
    "qorpera-claude-home-shell.mjs",
]
pinned_files = {"qorpera-native-provider-host.mjs"}
expected_uid = os.geteuid()

def is_sha64(value):
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)

if os.path.realpath(directory) != os.path.normpath(directory):
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR must not contain symlinked path components.")
dir_stat = os.lstat(directory)
if not stat.S_ISDIR(dir_stat.st_mode) or dir_stat.st_uid != expected_uid or (dir_stat.st_mode & 0o022) != 0:
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR has unsafe ownership or permissions.")

entries = sorted(os.listdir(directory))
expected_entries = sorted(["manifest.json", *expected_files])
if entries != expected_entries:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR must contain exact expected files (found {entries}).")

def read_verified_file(path, label):
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as err:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR unsafe file {label}: {err}")
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != expected_uid or (st.st_mode & 0o022) != 0:
            sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR unsafe file mode or owner for {label}.")
        chunks = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(fd)

manifest_bytes = read_verified_file(os.path.join(directory, "manifest.json"), "manifest.json")
if hashlib.sha256(manifest_bytes).hexdigest() != expected_manifest_sha:
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR manifest.json does not match EXEC_RUNTIME_BUNDLE_MANIFEST_SHA256.")
try:
    manifest = json.loads(manifest_bytes.decode("utf-8"))
except Exception as err:
    sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR manifest.json is not valid JSON: {err}")
if not isinstance(manifest, dict):
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR manifest.json must be a JSON object.")
if manifest.get("schema") != "qorpera.runtime-bundle-layer/v1":
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR has an invalid manifest schema.")
bundle_sha = manifest.get("runtimeBundleSha256")
if not is_sha64(bundle_sha):
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR has an invalid runtimeBundleSha256.")
if expected_bundle and bundle_sha != expected_bundle:
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR bundle sha256 does not match EXEC_RUNTIME_BUNDLE_SHA256.")
artifacts = manifest.get("artifacts")
if not isinstance(artifacts, list) or len(artifacts) != len(expected_files):
    sys.exit("EXEC_RUNTIME_BUNDLE_DIR artifacts list is invalid.")
by_name = {}
for item in artifacts:
    if not isinstance(item, dict):
        sys.exit("EXEC_RUNTIME_BUNDLE_DIR artifact entry must be an object.")
    name = item.get("file")
    if not isinstance(name, str) or name not in expected_files or name in by_name:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR unexpected or duplicate artifact: {name}")
    size = item.get("bytes")
    digest = item.get("sha256")
    if not isinstance(size, int) or isinstance(size, bool) or size < 1 or not is_sha64(digest):
        sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR invalid metadata for artifact: {name}")
    by_name[name] = (size, digest)

bundle_pin_bytes = bundle_sha.encode("ascii")
for name in expected_files:
    size, digest = by_name[name]
    data = read_verified_file(os.path.join(directory, name), name)
    actual_digest = hashlib.sha256(data).hexdigest()
    if len(data) != size or actual_digest != digest:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR digest mismatch for {name}")
    if name in pinned_files and bundle_pin_bytes not in data:
        sys.exit(f"EXEC_RUNTIME_BUNDLE_DIR compiled artifact {name} does not embed runtimeBundleSha256.")
    out_fd = os.open(os.path.join(snapshot_dir, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(out_fd, "wb") as out_handle:
        out_handle.write(data)
    sha_fd = os.open(os.path.join(snapshot_dir, f"{name}.sha256"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
    with os.fdopen(sha_fd, "w", encoding="ascii") as sha_handle:
        sha_handle.write(f"{actual_digest}\n")
PY
fi
for file in qorpera-shared-execution-service.mjs install-shared-execution-guest.sh manifest.json qorpera-folder qorpera-folder-mount@.service \
	qorpera-folder-relay@.socket qorpera-folder-relay@.service; do
	[[ -f ${PACKAGE}/${file} ]] || { echo "Package is incomplete: ${PACKAGE}/${file}" >&2; exit 1; }
done
# The installer refuses a folder program other than the pinned build, but only after the root disk is replaced:
# check it here, before anything stops.
pinned=$(sed -n 's/^EXPECTED_FOLDER_PROGRAM_SHA256="\([0-9a-f]\{64\}\)"$/\1/p' "${PACKAGE}/install-shared-execution-guest.sh")
if [[ -z ${pinned} || $(sha256sum "${PACKAGE}/qorpera-folder" | cut -d' ' -f1) != "${pinned}" ]]; then
	echo "${PACKAGE}/qorpera-folder is not the folder program the installer pins (${pinned:-none}); build it with scripts/build-folder-program.mjs from this commit." >&2
	exit 1
fi
for file in shared-execution.env runner-orchestrator.env credentials/qorpera-runner-provider credentials/qorpera-supabase-service-key; do
	[[ -f ${STAGING}/${file} ]] || { echo "Staging is incomplete: ${STAGING}/${file}" >&2; exit 1; }
done
# The service reads its slot count from the staged env (default 16); the host is
# sized and installed for EXEC_SLOTS. The two must agree.
staged_slots=$(sed -n 's/^QORPERA_SHARED_EXECUTION_SLOTS=//p' "${STAGING}/shared-execution.env")
if [[ ${staged_slots} != "${SLOTS}" ]]; then
	echo "${STAGING}/shared-execution.env must set QORPERA_SHARED_EXECUTION_SLOTS=${SLOTS} (it says '${staged_slots:-16 by default}')." >&2
	exit 1
fi
for name in QORPERA_SUPABASE_URL QORPERA_RUNNER_PROVIDER_ADAPTER QORPERA_NATIVE_CODEX_FENCE_SHA256; do
	grep -q "^${name}=" "${STAGING}/shared-execution.env" || { echo "${STAGING}/shared-execution.env has no ${name} line." >&2; exit 1; }
done
# The host's own credential is bound to this host id (G2-3e); checked before anything changes.
staged_host_id=$(sed -n 's/^QORPERA_SHARED_EXECUTION_HOST_ID=//p' "${STAGING}/shared-execution.env")
[[ ${staged_host_id} =~ ^[a-z][a-z0-9-]{0,62}$ ]] || { echo "${STAGING}/shared-execution.env has no valid QORPERA_SHARED_EXECUTION_HOST_ID." >&2; exit 1; }
for name in QORPERA_RUNNER_ORCHESTRATOR_ID QORPERA_RUNNER_ORCHESTRATOR_CONTROL_TOKEN; do
	[[ $(grep -c "^${name}=" "${STAGING}/runner-orchestrator.env") == 1 ]] || { echo "${STAGING}/runner-orchestrator.env must have exactly one ${name} line." >&2; exit 1; }
done
lxc image info "${FINGERPRINT}" --project "${PROJECT}" >/dev/null
if [[ -n ${EXEC_PREFLIGHT_ONLY:-} ]]; then
	echo "Inputs checked; nothing changed."
	exit 0
fi

exec_in() { lxc exec "${VM}" --project "${PROJECT}" -- "$@"; }
identity_devices() {
	lxc query "/1.0/instances/${VM}?project=${PROJECT}" \
		| python3 -c 'import json,sys; print("\n".join(sorted(k for k in json.load(sys.stdin)["devices"] if k.startswith("identity-"))))'
}
push() { lxc file push --project "${PROJECT}" --mode "$3" --uid 0 --gid 0 -p "$1" "${VM}$2"; }

if [[ -n ${FRESH} ]]; then
	# Only a host create-exec-host.sh just made: stopped, from this image, no identity devices.
	fresh=$(lxc query "/1.0/instances/${VM}?project=${PROJECT}" | python3 -c 'import json,sys; i=json.load(sys.stdin); print(i["status"], i["config"].get("volatile.base_image", ""), sum(k.startswith("identity-") for k in i["devices"]))')
	if [[ ${fresh} != "Stopped ${FINGERPRINT} 0" ]]; then
		echo "EXEC_FRESH is only for a host create-exec-host.sh just made (stopped, from this image, no identity devices)." >&2
		exit 1
	fi
	echo "New host: nothing to stop, check or rebuild."
else
	# No new run may be admitted from here on: the orchestrator goes first, then the
	# host is checked for anything still alive. A rebuild wipes the journals, so a
	# sandbox in flight (even one still retiring, with a release owed) must not exist.
	echo "Stopping the orchestrator before checking the host."
	exec_in systemctl disable --now qorpera-runner-orchestrator.service
	if [[ -n ${EXEC_CLEAR_PARKED:-} ]]; then
		# A parked slot keeps its host unit, has no runner, and its journal is archived. With the
		# orchestrator stopped no run can claim it, so it ends now. A runner or an active journal is a
		# run in flight: nothing is stopped and the rebuild refuses below.
		runners=$(exec_in systemctl list-units --no-legend --plain --state=active,activating,deactivating,reloading,refreshing 'qorpera-shared-runner@*')
		journals=$(exec_in sh -c 'ls /var/lib/qorpera-shared-execution/journals/*.json 2>/dev/null || true')
		if [[ -z ${runners} && -z ${journals} ]]; then
			# The exact units listed, never a glob: nothing to stop when nothing is parked.
			parked=$(exec_in systemctl list-units --no-legend --plain --state=active,activating,deactivating,reloading,refreshing 'qorpera-shared-run-host@*' | awk '{print $1}')
			if [[ -n ${parked} ]]; then
				# shellcheck disable=SC2086 # unit names, one per line, no spaces
				exec_in systemctl stop ${parked}
			fi
			echo "Ended $(printf '%s\n' "${parked}" | sed '/^$/d' | wc -l | tr -d ' ') parked hosts."
		fi
	fi
	echo "Refusing to rebuild while any sandbox exists:"
	units=$(exec_in systemctl list-units --no-legend --plain --state=active,activating,deactivating,reloading,refreshing 'qorpera-shared-run-host@*' 'qorpera-shared-runner@*')
	journals=$(exec_in sh -c 'ls /var/lib/qorpera-shared-execution/journals/*.json 2>/dev/null || true')
	if [[ -n ${units} || -n ${journals} ]]; then
		echo "  live on ${VM}:" >&2
		printf '  %s\n' ${units} ${journals} >&2
		echo "  wait for every sandbox to retire (or archive its journal after confirming its allocation is released), then retry." >&2
		echo "  Parked hosts alone end with EXEC_CLEAR_PARKED=1, or after one warm window (5 minutes)." >&2
		exit 1
	fi
	echo "  none."
	identities_before=$(identity_devices)
	lxc stop "${VM}" --project "${PROJECT}" || true
	lxc rebuild "${FINGERPRINT}" "${VM}" --project "${PROJECT}"
	# The login gateway may add identities meanwhile; none may be lost.
	lost=$(LC_ALL=C comm -23 <(printf '%s\n' "${identities_before}" | sed '/^$/d') <(identity_devices))
	if [[ -n ${lost} ]]; then
		echo "The rebuild lost Compute Identity devices; re-attach them before starting:" >&2
		printf '  %s\n' ${lost} >&2
		exit 1
	fi
	echo "Kept $(printf '%s\n' "${identities_before}" | sed '/^$/d' | wc -l | tr -d ' ') Compute Identity devices."
fi
lxc start "${VM}" --project "${PROJECT}"
for _ in $(seq 1 120); do
	if exec_in true 2>/dev/null; then break; fi
	sleep 2
done
exec_in true

echo "Installing the shared execution package."
exec_in rm -rf /var/lib/qorpera-bootstrap/shared-execution /var/lib/qorpera-bootstrap/shared-pkg
lxc file push --project "${PROJECT}" -r -p "${PACKAGE}" "${VM}/var/lib/qorpera-bootstrap/" >/dev/null
exec_in mv "/var/lib/qorpera-bootstrap/$(basename "${PACKAGE}")" /var/lib/qorpera-bootstrap/shared-execution
exec_in env "QORPERA_SHARED_EXECUTION_SLOTS=${SLOTS}" bash /var/lib/qorpera-bootstrap/shared-execution/install-shared-execution-guest.sh \
	| grep -v 'CPUAccounting\|strict user' | tail -1
if [[ -n ${BUNDLE_SNAPSHOT} ]]; then
	echo "Installing thin runtime bundle layer."
	for artifact in \
		qorpera-ephemeral-runner.mjs \
		qorpera-native-provider-host.mjs \
		qorpera-identity-recovery-restore.mjs \
		qorpera-native-isolation-child.mjs \
		qorpera-lxd-runner-bootstrap.mjs \
		qorpera-lxd-native-login-bootstrap.mjs \
		qorpera-claude-home-shell.mjs; do
		push "${BUNDLE_SNAPSHOT}/${artifact}" "/opt/qorpera-runner/${artifact}" 0555
		expected_sha=$(tr -d '\n' < "${BUNDLE_SNAPSHOT}/${artifact}.sha256")
		guest_sha=$(exec_in sha256sum "/opt/qorpera-runner/${artifact}" | awk '{ print $1 }')
		if [[ ${guest_sha} != "${expected_sha}" ]]; then
			echo "Guest checksum mismatch for /opt/qorpera-runner/${artifact}." >&2
			exit 1
		fi
		exec_in node --check "/opt/qorpera-runner/${artifact}"
	done
	rm -rf -- "${BUNDLE_SNAPSHOT}"
	BUNDLE_SNAPSHOT=""
	trap - EXIT
fi

echo "Configuring: the fence digest is taken from the image, never from the previous host."
fence=$(exec_in sha256sum /opt/qorpera-harnesses/native-company/codex | cut -d' ' -f1)
[[ ${fence} =~ ^[0-9a-f]{64}$ ]]
sed -i "s/^QORPERA_NATIVE_CODEX_FENCE_SHA256=.*/QORPERA_NATIVE_CODEX_FENCE_SHA256=${fence}/" "${STAGING}/shared-execution.env"
push "${STAGING}/shared-execution.env" /etc/qorpera/shared-execution.env 0600
# The rebuilt host lost the orchestrator's rotated control state; re-register
# the same orchestrator id with a fresh bootstrap control token (service role).
supabase_url=$(sed -n 's/^QORPERA_SUPABASE_URL=//p' "${STAGING}/shared-execution.env")
adapter=$(sed -n 's/^QORPERA_RUNNER_PROVIDER_ADAPTER=//p' "${STAGING}/shared-execution.env")
orchestrator_id=$(sed -n 's/^QORPERA_RUNNER_ORCHESTRATOR_ID=//p' "${STAGING}/runner-orchestrator.env")
control_token=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
control_sha256=$(printf '%s' "${control_token}" | sha256sum | cut -d' ' -f1)
service_key=$(tr -d '\n' < "${STAGING}/credentials/qorpera-supabase-service-key")
# The service key never appears on a command line: curl reads its headers from a
# file descriptor this shell owns.
# The body goes through standard input too: the control token's sha256 names the orchestrator's wake-up
# topic (migration 20260928319550), so it is kept off the command line like the key.
registered=$(printf '{"p_orchestrator_id":"%s","p_display_name":"shared-execution %s","p_provider_adapter":"%s","p_control_token_sha256":"%s","p_control_token_seconds":86400}' \
	"${orchestrator_id}" "${VM}" "${adapter}" "${control_sha256}" |
	curl -sS -X POST "${supabase_url}/rest/v1/rpc/qorpera_register_runner_orchestrator" \
		-K <(printf 'header = "apikey: %s"\nheader = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "${service_key}" "${service_key}") \
		--data-binary @-)
[[ ${registered} == *'"status": "active"'* || ${registered} == *'"status":"active"'* ]] || { unset service_key; echo "Orchestrator registration failed" >&2; exit 1; }
unset service_key
# The token goes through the environment, never a command line (/proc/*/cmdline is world-readable).
# Written to a temporary file and renamed, so a failed write never leaves an empty file.
CONTROL_TOKEN="${control_token}" python3 -c 'import os,re,sys
path = sys.argv[1]
with open(path, newline="") as f:
    text = f.read()
line = "QORPERA_RUNNER_ORCHESTRATOR_CONTROL_TOKEN=" + os.environ["CONTROL_TOKEN"]
text, count = re.subn(r"(?m)^QORPERA_RUNNER_ORCHESTRATOR_CONTROL_TOKEN=.*$", lambda _: line, text)
if count != 1:
    sys.exit("expected exactly one control token line")
temporary = path + ".new"
fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, os.stat(path).st_mode & 0o7777)
with os.fdopen(fd, "w", newline="") as f:
    f.write(text)
    f.flush()
    os.fsync(f.fileno())
os.replace(temporary, path)' "${STAGING}/runner-orchestrator.env"
unset control_token
push "${STAGING}/runner-orchestrator.env" /etc/qorpera/runner-orchestrator.env 0600
for name in "${STAGING}"/credentials/*; do
	# G2-5: the service key stays on the node host, for this script's own calls; the host and its slots hold none
	# (the service refuses one).
	[[ $(basename "${name}") == qorpera-supabase-service-key ]] && continue
	mode=0600
	[[ ${name} == *.crt ]] && mode=0644
	push "${name}" "/etc/qorpera/shared-execution-credentials/$(basename "${name}")" "${mode}"
done
exec_in chmod 700 /etc/qorpera/shared-execution-credentials
# G2-3e: the host's own credential (migration 20260928469230), for the service's own database calls. Minted here at
# every rebuild (the old one fails at once), bound by its sha256 to the host's adapter and orchestrator, written into
# the host straight from a private temporary directory: never into staging, onto a command line or into this
# script's output.
credential_dir=$(mktemp -d)
# Removed on every exit, the failures between the bind and the push included.
trap 'rm -rf -- "${credential_dir}"' EXIT
head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "${credential_dir}/token"
if [[ $(tr -d '\n' < "${credential_dir}/token" | wc -c | tr -d ' ') != 43 ]]; then
	echo "The host credential was not minted." >&2
	exit 1
fi
host_sha256=$(sha256sum "${credential_dir}/token" | cut -d' ' -f1)
service_key=$(tr -d '\n' < "${STAGING}/credentials/qorpera-supabase-service-key")
bound=$(printf '{"p_host_id":"%s","p_provider_adapter":"%s","p_orchestrator_id":"%s","p_credential_sha256":"%s"}' \
	"${staged_host_id}" "${adapter}" "${orchestrator_id}" "${host_sha256}" |
	curl -sS -X POST "${supabase_url}/rest/v1/rpc/qorpera_bind_execution_host_credential" \
		-K <(printf 'header = "apikey: %s"\nheader = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "${service_key}" "${service_key}") \
		--data-binary @-) || bound=""
unset service_key
if [[ ${bound} != *'"providerAdapter"'* ]]; then
	echo "Binding the host credential failed." >&2
	exit 1
fi
push "${credential_dir}/token" /etc/qorpera/shared-execution-credentials/qorpera-execution-host 0600
rm -rf -- "${credential_dir}"
trap - EXIT
echo "The host credential is bound (sha256 ${host_sha256})."
exec_in systemctl enable --now qorpera-shared-execution.service >/dev/null
sleep 2
status=$(exec_in systemctl is-active qorpera-shared-execution.service)
health=$(exec_in curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18450/healthz)
if [[ -n ${BUNDLE} ]]; then
	# Last, so a refused declaration (an unregistered bundle) leaves a host that is set up
	# and an orchestrator that is registered but undeclared.
	service_key=$(tr -d '\n' < "${STAGING}/credentials/qorpera-supabase-service-key")
	declared=$(curl -sS -X POST "${supabase_url}/rest/v1/rpc/qorpera_declare_runner_orchestrator_bundle" \
		-K <(printf 'header = "apikey: %s"\nheader = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "${service_key}" "${service_key}") \
		-d "{\"p_orchestrator_id\":\"${orchestrator_id}\",\"p_runtime_bundle_sha256\":\"${BUNDLE}\"}") || declared="(no reply from the database)"
	unset service_key
	declared_bundle=$(printf '%s' "${declared}" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("runtimeBundleSha256") or "")
except Exception:
    print("")')
	if [[ ${declared_bundle} != "${BUNDLE}" ]]; then
		declaration_failed=1
		declaration_reply=$(printf '%s' "${declared:-(empty reply)}" | head -c 300)
		BUNDLE=
	fi
fi
orchestrator=stopped
start_failed=
if [[ -n ${EXEC_START_ORCHESTRATOR:-} && -z ${declaration_failed:-} ]]; then
	if [[ ${status} == active && ${health} == 200 ]]; then
		exec_in systemctl enable --now qorpera-runner-orchestrator.service >/dev/null
		# Still running a few seconds later: a crash loop (Restart=on-failure) reads as activating.
		for wait in 2 3; do
			sleep "${wait}"
			orchestrator=$(exec_in systemctl is-active qorpera-runner-orchestrator.service || true)
			[[ ${orchestrator} == active ]] || break
		done
	fi
	[[ ${orchestrator} == active ]] || start_failed="the orchestrator is ${orchestrator} (service=${status}, healthz=${health})"
fi
echo "image=${FINGERPRINT} fence=${fence} slots=${SLOTS} bundle=${BUNDLE:-any} service=${status} healthz=${health} orchestrator=${orchestrator}"
if [[ -z ${FRESH} ]]; then
	echo "If the node's inventory policy lists this host exactly (no \"role\": \"execution-host\", #436), re-enrol its digest (image.* keys changed);"
	echo "identity devices are not part of it when the entry declares identityVolumes: lxc query '/1.0/instances/${VM}?project=${PROJECT}' | exec-host-inventory-digest.py --pool <pool> --source-prefix <prefix>"
	echo "A host listed by role needs no re-enrol while the release that pins this image is staged on the node."
fi
if [[ -n ${declaration_failed:-} ]]; then
	echo "The host is set up, but the bundle declaration failed; the orchestrator is stopped and would claim any bundle until it is declared. Declare it, then start it: ${declaration_reply}" >&2
	exit 1
fi
if [[ -n ${start_failed} ]]; then
	echo "The host is set up, but ${start_failed}: check its journal (lxc exec ${VM} --project ${PROJECT} -- journalctl -u qorpera-runner-orchestrator.service)." >&2
	exit 1
fi
if [[ ${orchestrator} != active ]]; then
	echo "Start the orchestrator when the cut is live: lxc exec ${VM} --project ${PROJECT} -- systemctl enable --now qorpera-runner-orchestrator.service"
fi
