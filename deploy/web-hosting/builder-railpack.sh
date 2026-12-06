#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 2 ]; then
	echo "Usage: $0 <source_dir> <image_tag>" >&2
	exit 2
fi

SOURCE_DIR="$1"
IMAGE_TAG="$2"
DOCKERFILE_REL="${QORPERA_DOCKERFILE:-}"
APP_PORT="${QORPERA_APP_PORT:-3000}"
BUILD_TIMEOUT_SEC="${QORPERA_BUILD_TIMEOUT_SEC:-600}"
PUSH_TIMEOUT_SEC="${QORPERA_PUSH_TIMEOUT_SEC:-300}"

if [ ! -d "$SOURCE_DIR" ]; then
	echo "Source directory not found: $SOURCE_DIR" >&2
	exit 3
fi

canonical_path() {
	local target="$1"
	if realpath -e "$target" 2>/dev/null; then
		return 0
	fi
	if [ -e "$target" ]; then
		realpath "$target" 2>/dev/null
		return $?
	fi
	return 1
}

if ! SOURCE_REAL="$(canonical_path "$SOURCE_DIR")" || [ ! -d "$SOURCE_REAL" ]; then
	echo "Failed to resolve source directory: $SOURCE_DIR" >&2
	exit 3
fi

assert_source_regular_file() {
	local target="$1"
	local label="$2"
	if [ -L "$target" ]; then
		echo "Symlink not allowed for ${label}: $target" >&2
		exit 4
	fi
	if [ ! -f "$target" ]; then
		echo "${label} not found: $target" >&2
		exit 4
	fi
	local resolved
	if ! resolved="$(canonical_path "$target")"; then
		echo "Failed to resolve ${label}: $target" >&2
		exit 4
	fi
	case "$resolved" in
		"${SOURCE_REAL}/"*)
			;;
		*)
			echo "Path escapes source directory for ${label}: $target" >&2
			exit 4
			;;
	esac
}

has_source_regular_file() {
	local target="$1"
	local label="$2"
	if [ -L "$target" ]; then
		echo "Symlink not allowed for ${label}: $target" >&2
		exit 4
	fi
	if [ ! -f "$target" ]; then
		return 1
	fi
	local resolved
	if ! resolved="$(canonical_path "$target")"; then
		echo "Failed to resolve ${label}: $target" >&2
		exit 4
	fi
	case "$resolved" in
		"${SOURCE_REAL}/"*)
			return 0
			;;
		*)
			echo "Path escapes source directory for ${label}: $target" >&2
			exit 4
			;;
	esac
}

if [ -z "${HOME:-}" ]; then
	HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
	if [ -z "$HOME" ]; then
		HOME="/var/lib/qorpera-coding-executor"
	fi
	export HOME
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/qorpera-build-XXXXXX")"
cleanup() {
	rm -rf "$WORK_DIR"
}
trap cleanup EXIT

generate_node_dockerfile() {
	local out_file="$1"
	local pkg_json="${SOURCE_REAL}/package.json"
	assert_source_regular_file "$pkg_json" "package.json"
	local pkg_manager="npm"
	if has_source_regular_file "${SOURCE_REAL}/pnpm-lock.yaml" "pnpm-lock.yaml"; then
		pkg_manager="pnpm"
	elif has_source_regular_file "${SOURCE_REAL}/yarn.lock" "yarn.lock"; then
		pkg_manager="yarn"
	elif has_source_regular_file "${SOURCE_REAL}/package-lock.json" "package-lock.json"; then
		pkg_manager="npm-ci"
	fi
	local run_pm="npm"
	if [ "$pkg_manager" = "pnpm" ]; then
		run_pm="pnpm"
	elif [ "$pkg_manager" = "yarn" ]; then
		run_pm="yarn"
	fi
	local has_build="0"
	local start_cmd="[\"${run_pm}\", \"start\"]"
	if command -v node >/dev/null 2>&1; then
		has_build="$(node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(p.scripts&&p.scripts.build?"1":"0")' "$pkg_json" 2>/dev/null || echo 0)"
		start_cmd="$(node -e '
const fs=require("fs");
const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
const dir=process.argv[2];
const pm=process.argv[3];
const isRegular=(name)=>{try{return fs.lstatSync(dir+"/"+name).isFile();}catch{return false;}};
if (p.scripts && p.scripts.start) { process.stdout.write(JSON.stringify([pm,"start"])); }
else if (p.main) { process.stdout.write(JSON.stringify(["node", String(p.main)])); }
else if (isRegular("server.js")) { process.stdout.write(JSON.stringify(["node","server.js"])); }
else if (isRegular("index.js")) { process.stdout.write(JSON.stringify(["node","index.js"])); }
else { process.stdout.write(JSON.stringify([pm,"start"])); }
' "$pkg_json" "$SOURCE_REAL" "$run_pm" 2>/dev/null || printf '["%s", "start"]' "$run_pm")"
	fi

	{
		echo "FROM docker.io/library/node:24-slim"
		echo "ARG PORT=3000"
		echo "WORKDIR /app"
		if [ "$pkg_manager" = "pnpm" ]; then
			echo "RUN corepack enable"
			echo "COPY package.json pnpm-lock.yaml ./"
			echo "RUN pnpm install --frozen-lockfile"
		elif [ "$pkg_manager" = "yarn" ]; then
			echo "RUN corepack enable"
			echo "COPY package.json yarn.lock ./"
			echo "RUN yarn install --frozen-lockfile"
		elif [ "$pkg_manager" = "npm-ci" ]; then
			echo "COPY package.json package-lock.json ./"
			echo "RUN npm ci --no-audit --no-fund"
		else
			echo "COPY package.json ./"
			echo "RUN npm install --no-audit --no-fund"
		fi
		echo "COPY . ."
		if [ "$has_build" = "1" ]; then
			echo "RUN ${run_pm} run build"
		fi
		echo "ENV NODE_ENV=production"
		echo "ENV HOST=0.0.0.0"
		echo "ENV PORT=\${PORT}"
		echo "EXPOSE \${PORT}"
		echo "CMD ${start_cmd}"
	} >"$out_file"
}

generate_python_dockerfile() {
	local out_file="$1"
	local has_app="0"
	if has_source_regular_file "${SOURCE_REAL}/app.py" "app.py"; then
		has_app="1"
	fi
	local start_cmd='["python3", "app.py"]'
	if [ "$has_app" = "0" ] && has_source_regular_file "${SOURCE_REAL}/main.py" "main.py"; then
		start_cmd='["python3", "main.py"]'
	elif [ "$has_app" = "0" ] && has_source_regular_file "${SOURCE_REAL}/server.py" "server.py"; then
		start_cmd='["python3", "server.py"]'
	fi

	local has_requirements="0"
	local has_pyproject="0"
	if has_source_regular_file "${SOURCE_REAL}/requirements.txt" "requirements.txt"; then
		has_requirements="1"
	fi
	if has_source_regular_file "${SOURCE_REAL}/pyproject.toml" "pyproject.toml"; then
		has_pyproject="1"
	fi

	{
		echo "FROM docker.io/library/python:3.12-slim"
		echo "ARG PORT=3000"
		echo "WORKDIR /app"
		if [ "$has_requirements" = "1" ]; then
			echo "COPY requirements.txt ./"
			echo "RUN pip install --no-cache-dir -r requirements.txt"
		fi
		echo "COPY . ."
		if [ "$has_pyproject" = "1" ] && [ "$has_requirements" = "0" ]; then
			echo "RUN pip install --no-cache-dir ."
		fi
		echo "ENV HOST=0.0.0.0"
		echo "ENV PORT=\${PORT}"
		echo "EXPOSE \${PORT}"
		echo "CMD ${start_cmd}"
	} >"$out_file"
}

resolve_registry_auth_file() {
	if [ -n "${QORPERA_REGISTRY_AUTH_FILE:-}" ] && [ -r "${QORPERA_REGISTRY_AUTH_FILE}" ]; then
		printf '%s' "${QORPERA_REGISTRY_AUTH_FILE}"
	elif [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -r "${CREDENTIALS_DIRECTORY}/qorpera-web-registry-auth" ]; then
		printf '%s' "${CREDENTIALS_DIRECTORY}/qorpera-web-registry-auth"
	elif [ -r "/etc/qorpera-web/registry-push.auth" ]; then
		printf '%s' "/etc/qorpera-web/registry-push.auth"
	fi
}

write_registry_auth_json() {
	local auth_file="$1"
	local out_json="$2"
	local registry_host="${IMAGE_TAG%%/*}"
	local auth_b64
	auth_b64="$(tr -d '\r\n' <"$auth_file" | base64 | tr -d '\r\n')"
	if [ -z "$auth_b64" ]; then
		return 1
	fi
	(
		umask 077
		printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$registry_host" "$auth_b64" >"$out_json"
	)
}

DOCKERFILE_PATH=""
USE_RAILPACK="0"
if [ -n "$DOCKERFILE_REL" ]; then
	case "$DOCKERFILE_REL" in
		/*|*..*|*\\*)
			echo "Invalid dockerfile path: $DOCKERFILE_REL" >&2
			exit 4
			;;
	esac
	DOCKERFILE_PATH="${SOURCE_REAL}/${DOCKERFILE_REL}"
	assert_source_regular_file "$DOCKERFILE_PATH" "Dockerfile"
elif has_source_regular_file "${SOURCE_REAL}/Dockerfile" "Dockerfile"; then
	DOCKERFILE_PATH="${SOURCE_REAL}/Dockerfile"
elif command -v railpack >/dev/null 2>&1 && command -v docker >/dev/null 2>&1; then
	USE_RAILPACK="1"
elif has_source_regular_file "${SOURCE_REAL}/package.json" "package.json"; then
	DOCKERFILE_PATH="${WORK_DIR}/Dockerfile.generated"
	generate_node_dockerfile "$DOCKERFILE_PATH"
elif has_source_regular_file "${SOURCE_REAL}/requirements.txt" "requirements.txt" || has_source_regular_file "${SOURCE_REAL}/pyproject.toml" "pyproject.toml"; then
	DOCKERFILE_PATH="${WORK_DIR}/Dockerfile.generated"
	generate_python_dockerfile "$DOCKERFILE_PATH"
else
	echo "No Dockerfile, package.json, or Python project found in $SOURCE_DIR" >&2
	exit 5
fi

IMAGE_LAST_SEGMENT="${IMAGE_TAG##*/}"
if [[ "$IMAGE_LAST_SEGMENT" == *:* ]]; then
	IMAGE_REPO="${IMAGE_TAG%:*}"
else
	IMAGE_REPO="$IMAGE_TAG"
fi

if command -v buildah >/dev/null 2>&1 && [ "$USE_RAILPACK" = "0" ]; then
	BUILDAH_NET="${QORPERA_BUILDAH_NETWORK:-}"
	if [ -z "$BUILDAH_NET" ]; then
		if command -v pasta >/dev/null 2>&1; then
			DEFAULT_IF4=""
			if command -v ip >/dev/null 2>&1; then
				DEFAULT_IF4="$(ip -4 route show default 2>/dev/null | awk '{for (i=1; i<=NF; i++) if ($i=="dev" && i<NF) {print $(i+1); exit}}' || true)"
			fi
			if [ -n "$DEFAULT_IF4" ] && [[ "$DEFAULT_IF4" =~ ^[A-Za-z0-9._-]+$ ]]; then
				BUILDAH_NET="pasta:--no-map-gw,-T,none,-U,none,--outbound-if4,${DEFAULT_IF4}"
			else
				BUILDAH_NET="pasta:--no-map-gw,-T,none,-U,none"
			fi
		elif command -v slirp4netns >/dev/null 2>&1; then
			BUILDAH_NET="slirp4netns:allow_host_loopback=false"
		else
			echo "Neither pasta nor slirp4netns is installed for isolated build networking" >&2
			exit 5
		fi
	fi
	if [ "$BUILDAH_NET" = "host" ]; then
		echo "Host network mode is forbidden for tenant image builds" >&2
		exit 5
	fi

	STORAGE_ROOT="${QORPERA_BUILDAH_ROOT:-${HOME}/.local/share/containers/storage}"
	STORAGE_RUNROOT="${QORPERA_BUILDAH_RUNROOT:-${STORAGE_ROOT}.runroot}"
	mkdir -p "$STORAGE_ROOT" "$STORAGE_RUNROOT" "${HOME}/.config/containers"
	BUILDAH_ARGS=(
		--root "$STORAGE_ROOT"
		--runroot "$STORAGE_RUNROOT"
		--storage-driver overlay
		--storage-opt overlay.ignore_chown_errors=true
	)
	buildah_cleanup() {
		buildah "${BUILDAH_ARGS[@]}" rmi "$IMAGE_TAG" >/dev/null 2>&1 || true
		buildah "${BUILDAH_ARGS[@]}" rmi --prune >/dev/null 2>&1 || true
		rm -rf "$WORK_DIR"
	}
	trap buildah_cleanup EXIT
	timeout --kill-after=30s "$BUILD_TIMEOUT_SEC" buildah "${BUILDAH_ARGS[@]}" bud \
		--isolation=oci \
		"--network=${BUILDAH_NET}" \
		--build-arg "PORT=${APP_PORT}" \
		-f "$DOCKERFILE_PATH" \
		-t "$IMAGE_TAG" \
		"$SOURCE_REAL" >&2

	PUSH_ARGS=()
	case "$IMAGE_TAG" in
		127.*/*|localhost:*/*|localhost/*)
			PUSH_ARGS+=(--tls-verify=false)
			;;
	esac
	AUTH_FILE="$(resolve_registry_auth_file || true)"
	if [ -n "$AUTH_FILE" ]; then
		AUTH_JSON="${WORK_DIR}/registry-auth.json"
		if write_registry_auth_json "$AUTH_FILE" "$AUTH_JSON"; then
			PUSH_ARGS+=(--authfile "$AUTH_JSON")
		fi
	fi
	DIGEST_FILE="${WORK_DIR}/digest"
	timeout --kill-after=30s "$PUSH_TIMEOUT_SEC" buildah "${BUILDAH_ARGS[@]}" push "${PUSH_ARGS[@]}" --digestfile "$DIGEST_FILE" "$IMAGE_TAG" "docker://${IMAGE_TAG}" >&2
	DIGEST="$(tr -d '[:space:]' <"$DIGEST_FILE")"
	buildah "${BUILDAH_ARGS[@]}" rmi "$IMAGE_TAG" >/dev/null 2>&1 || true
	DIGEST_REF="${IMAGE_REPO}@${DIGEST}"
elif command -v docker >/dev/null 2>&1; then
	if [ "$USE_RAILPACK" = "1" ]; then
		timeout --kill-after=30s "$BUILD_TIMEOUT_SEC" railpack build "$SOURCE_REAL" --name "$IMAGE_TAG" --env "PORT=${APP_PORT}" >&2
	else
		timeout --kill-after=30s "$BUILD_TIMEOUT_SEC" docker build --pull=false --build-arg "PORT=${APP_PORT}" -f "$DOCKERFILE_PATH" -t "$IMAGE_TAG" "$SOURCE_REAL" >&2
	fi
	AUTH_FILE="$(resolve_registry_auth_file || true)"
	if [ -n "$AUTH_FILE" ]; then
		DOCKER_CFG_DIR="${WORK_DIR}/docker-config"
		(
			umask 077
			mkdir -p "$DOCKER_CFG_DIR"
		)
		if write_registry_auth_json "$AUTH_FILE" "${DOCKER_CFG_DIR}/config.json"; then
			DOCKER_CONFIG="$DOCKER_CFG_DIR" timeout --kill-after=30s "$PUSH_TIMEOUT_SEC" docker push "$IMAGE_TAG" >&2
		else
			timeout --kill-after=30s "$PUSH_TIMEOUT_SEC" docker push "$IMAGE_TAG" >&2
		fi
	else
		timeout --kill-after=30s "$PUSH_TIMEOUT_SEC" docker push "$IMAGE_TAG" >&2
	fi
	DIGEST_REF="$(docker inspect --format='{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE_TAG" 2>/dev/null | grep -F "${IMAGE_REPO}@sha256:" | head -n 1 || true)"
	if [ -z "$DIGEST_REF" ]; then
		DIGEST_REF="$(docker inspect --format='{{index .RepoDigests 0}}' "$IMAGE_TAG" 2>/dev/null || true)"
	fi
else
	echo "Neither buildah nor docker is installed" >&2
	exit 5
fi

if [ -z "$DIGEST_REF" ] || [[ ! "$DIGEST_REF" =~ @sha256:[0-9a-f]{64}$ ]]; then
	echo "Failed to resolve immutable OCI digest for $IMAGE_TAG" >&2
	exit 6
fi

printf '%s\n' "$DIGEST_REF"
