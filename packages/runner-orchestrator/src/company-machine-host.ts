import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES,
	CLOUD_CODING_COMMAND_PAGE_BYTES,
	CLOUD_MACHINE_FOLDER_LIMITS,
	CLOUD_MACHINE_FOLDER_LOST,
	CLOUD_MACHINE_GUEST_PATHS,
	CLOUD_MACHINE_HOME,
	type CloudCodingCommandRead,
	type CloudCodingNasPolicy,
	type CloudMachineCommandFolder,
	type CloudMachineCommandReceipt,
	type CloudMachineFolderNotSaved,
	cloudMachineFolderBytes,
	idleRuleBusy,
	isCloudMachineFolderLost,
	isRecord,
	parseCloudCodingNasPolicy,
	parseCloudMachineCommandFolder,
	parseCloudMachineCommandReceipt,
	UUID_PATTERN,
} from "@qorpera/contracts";
import { withAbortScope, withTimeoutScope } from "./abort-scope.ts";
import type { AgentPlug } from "./agent-plug.ts";
import { CodingControlBusy, CodingControlRefused } from "./coding-executor.ts";
import {
	type CodingMachineIntent,
	isPausedInstance,
	reconcileCodingMachine,
	waitPendingLxdOperation,
} from "./coding-machine.ts";
import { type CodingNasStorage, createCodingNasStorage } from "./coding-storage.ts";
import {
	type CompanyMachinePolicy,
	type LxdCompanyMachineBinding,
	lxdCompanyMachineJournalPlan,
	lxdCompanyMachineName,
	parseCompanyMachinePolicy,
} from "./company-machine.ts";
import {
	type CompanyMachineAppAuthority,
	type CompanyMachineAppHealthResult,
	type CompanyMachineAppLogLine,
	type CompanyMachineAppLogsRequest,
	type CompanyMachineAppLogsResult,
	type CompanyMachineAppReloadRequest,
	type CompanyMachineAppReloadResult,
	type CompanyMachineAppStartRequest,
	type CompanyMachineAppStartResult,
	type CompanyMachineAppStopResult,
	CompanyMachineAppSupervisor,
} from "./company-machine-app-supervisor.ts";
import { type CompanyMachineDiskPlacement, CompanyMachineDiskReader } from "./company-machine-disk.ts";
import { COMPANY_MACHINE_DESKTOP_FIGURE, companyMachineDesktopFigure } from "./company-machine-figure.ts";
import {
	COMPANY_MACHINE_BEFORE_PAUSE,
	COMPANY_MACHINE_WOKEN,
	HOST_MEMORY_SPARE_BYTES,
	PausedMachineMemory,
	setGuestClock,
} from "./company-machine-pause.ts";
import {
	type BootFolder,
	PlacementRuntimeRegistry,
	type PointerFence,
	type PointerMover,
	type StillNotSaved,
} from "./company-machine-placement-registry.ts";
import type { CompanyMachineStandbyPool } from "./company-machine-standby-pool.ts";
import {
	COMPANY_MACHINE_DESKTOP_VIEW,
	COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM,
	type DesktopStreamOptions,
	type DesktopStreamRelease,
	type DesktopStreamSink,
} from "./company-machine-stream.ts";
import type { DesktopRelaySpec, WatchedDesktop } from "./company-machine-stream-process.ts";
import { COMPANY_MACHINE_DESKTOP_TIME_ZONE, companyMachineDesktopTimeZone } from "./company-machine-time-zone.ts";
import type { FolderCommandWindow, FolderControl, MachineBoundary } from "./folder-control.ts";
import type {
	LxdInstanceExecPipeClient,
	LxdInstanceExecStreamClient,
	LxdStandbyClient,
	LxdStoragePoolUseClient,
	LxdTrackedClient,
} from "./lxd-client.ts";
import { checkDirectory, code } from "./lxd-office-journal-files.ts";
import { LINE_PIPE_BYTES, LinePipe, sftpBytes, sftpLines } from "./machine-exec-server.ts";
import { MachineGuestDaemonPool, MachineGuestDaemonRefusal } from "./machine-guest-daemon.ts";
import { type HomeFolderSession, HomeOutputGate, parseHomeFolderAnswer } from "./machine-home-folder.ts";

async function awaitRaceAbort(promise: Promise<unknown>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return;
	let onAbort: (() => void) | undefined;
	try {
		await Promise.race([
			promise,
			new Promise<void>((resolve) => {
				onAbort = () => resolve();
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

async function runLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++]!;
			await run(item);
		}
	});
	await Promise.all(workers);
}

const SHA = /^[0-9a-f]{64}$/;
const PASS = /^[A-Za-z0-9_-]{43}$/;
const PATHS = CLOUD_MACHINE_GUEST_PATHS;
export const COMPANY_MACHINE_LEASE_MS = 900000;
const FOLDER_WAIT_MS = 20000;
const BOUNDARY_MS = 15000;
const WINDOWS_MS = 30000;
const HOME_RELEASE_SPACING_MS = 200;
const HOME_RELEASE_BURST = 4;
const HOME_SFTP_RELEASE_SPACING_MS = 0;
const HOME_RELEASE_TRIES = 3;
const HOME_OUTPUT_WAIT_BYTES = 16 * 1024 * 1024;
const FINAL_BOUNDARY_MS = 60000;
const FOLDER_MOUNT_MS = 100000;
const FOLDER_OPENS = 3;
const FOLDER_GONE_MS = 90000;
const REBOOT_MS = 30000;
const DELIVERY_MS = 30000;
const ON_BOOT = 'read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ] && exec "$@"';
const HOME_CODEX_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; [ -f "$1" ] || exit 98; exec /usr/bin/sha256sum -- "$1"';
const HOME_CODEX_HASH_MS = 60000;
const HOME_SFTP_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; [ -x "$1" ] || exit 98';

export function companyMachineHomeCommand(
	bootId: string,
	sessionId: string,
	channel: string,
	kind: "exec" | "sftp" = "exec",
): string[] {
	if (
		!UUID_PATTERN.test(bootId) ||
		!UUID_PATTERN.test(sessionId) ||
		!/^[0-9a-f]{8,32}$/.test(channel) ||
		(kind !== "exec" && kind !== "sftp")
	)
		throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
	const environment = {
		HOME: CLOUD_MACHINE_HOME.home,
		USER: CLOUD_MACHINE_HOME.account,
		LOGNAME: CLOUD_MACHINE_HOME.account,
		CODEX_HOME: `${CLOUD_MACHINE_HOME.home}/.codex`,
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		LANG: "C.UTF-8",
		TZ: "UTC",
		NO_COLOR: "1",
	};
	return [
		"/bin/sh",
		"-c",
		ON_BOOT,
		bootId,
		"/usr/bin/systemd-run",
		"--quiet",
		"--pipe",
		"--wait",
		"--collect",
		"--service-type=exec",
		"--expand-environment=no",
		`--unit=${CLOUD_MACHINE_HOME.unitPrefix}${sessionId}-${kind === "sftp" ? "sftp-" : ""}${channel}`,
		`--slice=${PATHS.slice}`,
		`--uid=${CLOUD_MACHINE_HOME.uid}`,
		`--gid=${CLOUD_MACHINE_HOME.gid}`,
		`--working-directory=${CLOUD_MACHINE_HOME.cwd}`,
		"--property=KillMode=control-group",
		"--property=TimeoutStopSec=10",
		...Object.entries(environment).map(([key, value]) => `--setenv=${key}=${value}`),
		...(kind === "sftp"
			? [CLOUD_MACHINE_HOME.sftpServer]
			: [CLOUD_MACHINE_HOME.codex, "exec-server", "--listen", "stdio"]),
	];
}
export const COMPANY_MACHINE_CODING_VALUE_HELPER = "/opt/qorpera-machine/cloud-machine-coding-value.mjs";
const CODING_VALUE_ON_BOOT =
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97; [ -f "$2" ] || exit 98; exec "$@"';
const CODING_VALUE_OUTPUT_BYTES = 16384;
const CODING_VALUE_MS = 20000;
const CODING_VALUE_WAIT_MS = 6000;
const CODING_VALUE_CLEAR_MS = 10000;
export const COMPANY_MACHINE_ACCOUNT_FILL_HELPER = "/opt/qorpera-machine/cloud-machine-account-fill.mjs";
const ACCOUNT_FILL_OUTPUT_BYTES = 4096;
const ACCOUNT_FILL_MS = 24000;
const SCREEN_CLEAR_MS = 3000;
export const COMPANY_MACHINE_SCREEN_HELPER = "/opt/qorpera-machine/cloud-machine-screen.mjs";
const SCREEN_HEADER_BYTES = 65536;
const SCREEN_PNG_BYTES = 8 * 1024 * 1024;
const SCREEN_OUTPUT_BYTES = SCREEN_PNG_BYTES + SCREEN_HEADER_BYTES;
const SCREEN_DAEMON_SCHEMA = "qorpera.machine-screen-daemon/v1";
const SCREEN_DAEMON_MAX_FRAME_BYTES = 12 * 1024 * 1024;
const SCREEN_REFUSAL_SCHEMA = "qorpera.machine-screen-refusal/v1";
const SCREEN_MS = 22000;
const SCREEN_BOUNDARY_MS = 4000;
const SCREEN_ACTION_GRACE_MS = 11000;
const SCREEN_EXITS: Readonly<Record<number, string>> = Object.freeze({
	96: "SCREEN_ACTION_TAKEN",
	97: "MACHINE_BOOT_CHANGED",
	98: "MACHINE_IMAGE_WITHOUT_SCREEN",
});
const SCREEN_VERBS = ["click", "double", "move", "drag", "type", "key", "scroll", "open"];
const SCREEN_MAX_WIDTH = 3840;
const SCREEN_MAX_HEIGHT = 2160;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const COMPANY_MACHINE_MEMBER_LOOK = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"command -v scrot >/dev/null 2>&1 || exit 98",
	"{ systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo >/dev/null 2>&1; } || exit 95",
	'if [ "$3" != - ]; then',
	"	{ exec 9>>/run/qorpera-pointer/lock && flock -w 2 9; } 2>/dev/null || exit 93",
	"	inc=$(readlink /run/systemd/units/invocation:qorpera-machine-desktop.service 2>/dev/null) || exit 93",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	'	[ "$(cat /run/qorpera-pointer/fence 2>/dev/null)" = "$3" ] && [ "$inc" = "${3#* }" ] || exit 93',
	"	exec 9>&-",
	"fi",
	'if [ "$1" = keep ]; then touch -c /run/qorpera-desktop/last-use; fi',
	"umask 077",
	"d=/run/qorpera-view",
	'mkdir -p "$d" || exit 1',
	'if now=$(date +%s) && [ -n "$now" ]; then',
	'\tfor old in "$d"/look-*.png; do',
	'\t\tm=$(stat -c %Y "$old" 2>/dev/null) && [ -n "$m" ] && [ $((now - m)) -gt 60 ] && rm -f "$old"',
	"\tdone",
	"fi",
	'f="$d/look-$$.png"',
	"trap 'rm -f \"$f\"' EXIT",
	'if [ "$2" = plain ]; then DISPLAY=:1 scrot --overwrite --silent "$f" 2>/dev/null || exit 1;',
	'else DISPLAY=:1 scrot --pointer --overwrite --silent "$f" 2>/dev/null || exit 1; fi',
	`s=$(stat -c %s "$f" 2>/dev/null) && [ -n "$s" ] && [ "$s" -le ${SCREEN_PNG_BYTES} ] || exit 94`,
	'cat "$f"',
].join("\n");
export const COMPANY_MACHINE_MEMBER_POINTER = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"command -v python3 >/dev/null 2>&1 || exit 98",
	"{ systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo >/dev/null 2>&1; } || exit 95",
	'exec python3 -c "$1" "$2"',
].join("\n");
export const COMPANY_MACHINE_MEMBER_POINTER_PROGRAM = [
	"import ctypes, fcntl, os, re, sys, time",
	"FENCE = re.compile(r'([0-9a-f]{16}:[0-9]{1,15}) ([0-9a-f]{32})')",
	"mine = sys.argv[1] if len(sys.argv) > 1 else ''",
	"if not re.fullmatch(r'[0-9a-f]{32}', mine):",
	"    sys.exit(1)",
	"try:",
	"    lock = os.open('/run/qorpera-pointer/lock', os.O_WRONLY)",
	"except OSError:",
	"    sys.exit(96)",
	"def hold():",
	"    until = time.monotonic() + 2",
	"    while True:",
	"        try:",
	"            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)",
	"            return True",
	"        except BlockingIOError:",
	"            if time.monotonic() >= until:",
	"                return False",
	"            time.sleep(0.002)",
	"def current():",
	"    try:",
	"        with open('/run/qorpera-pointer/fence') as f:",
	"            kept = FENCE.fullmatch(f.read().strip())",
	"        now = os.readlink('/run/systemd/units/invocation:qorpera-machine-desktop.service')",
	"    except OSError:",
	"        return None",
	"    if not kept or kept.group(2) != mine or now != mine:",
	"        return None",
	"    return kept.group(1)",
	"def still():",
	"    if not hold():",
	"        return False",
	"    try:",
	"        return current() is not None",
	"    finally:",
	"        fcntl.flock(lock, fcntl.LOCK_UN)",
	"if not still():",
	"    sys.exit(96)",
	"try:",
	"    x11 = ctypes.CDLL('libX11.so.6')",
	"    xtest = ctypes.CDLL('libXtst.so.6')",
	"except OSError:",
	"    sys.exit(98)",
	"x11.XOpenDisplay.restype = ctypes.c_void_p",
	"x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
	"x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]",
	"xtest.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]",
	"display = x11.XOpenDisplay(b':1')",
	"if not display:",
	"    sys.exit(95)",
	"if not still():",
	"    sys.exit(96)",
	"touched = 0.0",
	"for line in sys.stdin.buffer:",
	"    words = line.split()",
	"    if len(words) != 3 or not all(word.isdigit() and len(word) <= 4 for word in words[:2]):",
	"        continue",
	"    if not hold():",
	"        sys.exit(94)",
	"    try:",
	"        fence = current()",
	"        if fence is None or words[2].decode('ascii', 'replace') != fence:",
	"            sys.exit(94)",
	"        xtest.XTestFakeMotionEvent(display, -1, int(words[0]), int(words[1]), 0)",
	"        x11.XSync(display, 0)",
	"    finally:",
	"        fcntl.flock(lock, fcntl.LOCK_UN)",
	"    now = time.monotonic()",
	"    if now - touched >= 30:",
	"        touched = now",
	"        try:",
	"            os.utime('/run/qorpera-desktop/last-use')",
	"        except OSError:",
	"            pass",
].join("\n");
export const COMPANY_MACHINE_POINTER_FENCE = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	'printf %s "$1" | grep -qxE "[0-9a-f]{16}:[0-9]{1,15}" || exit 1',
	"install -d -o root -g root -m 0700 /run/qorpera-pointer || exit 1",
	"exec 9>>/run/qorpera-pointer/lock || exit 1",
	"flock -w 2 9 || exit 1",
	"now=$(readlink /run/systemd/units/invocation:qorpera-machine-desktop.service 2>/dev/null) || now=",
	"systemctl is-active --quiet qorpera-machine-desktop.service || now=",
	'printf %s "$now" | grep -qxE "[0-9a-f]{32}" || now=none',
	"old=$(cat /run/qorpera-pointer/fence 2>/dev/null) || old=",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	"kept=${old%% *}",
	"fence=$1",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	'if printf %s "$kept" | grep -qxE "[0-9a-f]{16}:[0-9]{1,15}" && [ "${kept%%:*}" = "${1%%:*}" ]; then',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	'\t[ "${kept##*:}" -gt "${1##*:}" ] && fence=$kept',
	"fi",
	'if [ "$old" != "$fence $now" ]; then',
	'\tprintf "%s %s" "$fence" "$now" > /run/qorpera-pointer/fence.new || exit 1',
	"\tmv -f /run/qorpera-pointer/fence.new /run/qorpera-pointer/fence || exit 1",
	"fi",
	"cat /run/qorpera-pointer/fence || exit 1",
].join("\n");
const POINTER_FENCE_MS = 3000;
const POINTER_FENCE_AFTER_MOVER_MS = 5000;
const POINTER_FENCE_ROUNDS = 4;
const MEMBER_STREAM_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_WATCHED_DESKTOPS = 8;
const DESKTOP_START_GAP_MS = 2000;
const NODE_START_GAP_MS = 500;
// WHY: Reuse an ok stream release check across frame cycles within a short heartbeat window so 30 fps frames do not block on SQL per frame.
export const STREAM_RELEASE_CACHE_MS = 1000;

function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			globalThis.clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = globalThis.setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

export function desktopRelay(
	client: Required<LxdInstanceExecPipeClient>,
	spec: DesktopRelaySpec,
): DesktopStreamOptions["run"] {
	return (stdout, stdin, signal) =>
		client
			.execInstancePipe(
				spec.project,
				spec.name,
				{
					command: [...spec.command],
					environment: {},
					cwd: "/",
					stdin,
					maxStdoutBytes: spec.maxStdoutBytes,
					stdout,
					stderrTailBytes: 0,
				},
				signal,
			)
			.then((result) => result.exitCode);
}
const MEMBER_POINTER_IDLE_MS = 20000;
const MEMBER_POINTER_FAILED_MS = 3000;
const MEMBER_POINTER_PLAIN_MS = 10000;
const MEMBER_POINTER_EXITS: Readonly<
	Record<number, "DESKTOP_NOT_RUNNING" | "MACHINE_BOOT_CHANGED" | "MACHINE_IMAGE_WITHOUT_SCREEN">
> = Object.freeze({
	95: "DESKTOP_NOT_RUNNING",
	96: "DESKTOP_NOT_RUNNING",
	97: "MACHINE_BOOT_CHANGED",
	98: "MACHINE_IMAGE_WITHOUT_SCREEN",
});
const MEMBER_LOOK_MS = 6000;
const MEMBER_LOOK_EXITS: Readonly<Record<number, CompanyMachineMemberLookRefusal>> = Object.freeze({
	95: "DESKTOP_NOT_RUNNING",
	97: "MACHINE_BOOT_CHANGED",
	98: "MACHINE_IMAGE_WITHOUT_SCREEN",
});
type ClipboardClearUse = "screen" | "save";
export const COMPANY_MACHINE_CLIPBOARD_CLEAR = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	'case "$1" in screen) bound=0.5 ;; save) bound=2 ;; *) exit 1 ;; esac',
	"[ -S /tmp/.X11-unix/X1 ] || exit 0",
	"[ -x /usr/bin/xsel ] || exit 98",
	"export DISPLAY=:1",
	"for selection in --clipboard --primary; do",
	'\t/usr/bin/timeout --signal=KILL "$bound" /usr/bin/xsel --logfile /dev/null "$selection" --clear || exit 1',
	"done",
	"for selection in --clipboard --primary; do",
	'\tleft=$({ /usr/bin/timeout --signal=KILL "$bound" /usr/bin/xsel --logfile /dev/null "$selection" --output --selectionTimeout 3000 || echo failed; } | /usr/bin/wc -c)',
	'\t[ "$left" -eq 0 ] || exit 2',
	"done",
].join("\n");

export const COMPANY_MACHINE_MEMBER_TYPE = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"{ command -v xdotool && command -v xsel; } >/dev/null 2>&1 || exit 98",
	"{ systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo >/dev/null 2>&1; } || exit 95",
	"touch -c /run/qorpera-desktop/last-use",
	"text=$(cat; printf x) || exit 1",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	"text=${text%x}",
	"export DISPLAY=:1",
	'if [ "$1" = paste ]; then',
	"\tfor selection in --clipboard --primary; do",
	'\t\tprintf %s "$text" | xsel --logfile /dev/null "$selection" --input >/dev/null 2>&1 || exit 1',
	"\tdone",
	"\txdotool key --clearmodifiers shift+Insert || exit 1",
	"\tsleep 0.2",
	"else",
	'\tprintf %s "$text" | xdotool type --delay 2 --file - || exit 1',
	"fi",
].join("\n");
const MEMBER_TYPE_UNIT_SECONDS = 10;
const MEMBER_TYPE_MS = 12000;
const MEMBER_TYPE_DESCRIPTION = "qorpera member text";
export function companyMachineMemberTypeCommand(
	bootId: string,
	mode: "type" | "paste",
	options: { seconds?: number; path?: string; slice?: string } = {},
): string[] {
	return [
		"/usr/bin/systemd-run",
		"--quiet",
		"--wait",
		"--pipe",
		"--collect",
		"--expand-environment=no",
		`--slice=${options.slice ?? "qorpera-machine.slice"}`,
		"-p",
		`RuntimeMaxSec=${options.seconds ?? MEMBER_TYPE_UNIT_SECONDS}`,
		"-p",
		"KillMode=control-group",
		"-p",
		"KillSignal=SIGKILL",
		`--description=${MEMBER_TYPE_DESCRIPTION}`,
		"--setenv=DISPLAY=:1",
		`--setenv=PATH=${options.path ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}`,
		"--setenv=HOME=/root",
		"--setenv=LANG=C.UTF-8",
		"--setenv=USER=root",
		"--",
		"/bin/sh",
		"-c",
		COMPANY_MACHINE_MEMBER_TYPE,
		bootId,
		mode,
	];
}
const MEMBER_TYPE_EXITS: Readonly<Record<number, string>> = Object.freeze({
	95: "DESKTOP_NOT_RUNNING",
	97: "MACHINE_BOOT_CHANGED",
	98: "MACHINE_IMAGE_WITHOUT_SCREEN",
});
export const COMPANY_MACHINE_MEMBER_START = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"command -v desktop >/dev/null 2>&1 || exit 98",
	"running=0",
	"{ systemctl is-active --quiet qorpera-machine-desktop.service && DISPLAY=:1 xdpyinfo >/dev/null 2>&1; } && running=1",
	"desktop start >/dev/null 2>&1",
	"code=$?",
	'[ "$code" = 0 ] && [ "$running" = 1 ] && exit 92',
	'exit "$code"',
].join("\n");
const MEMBER_START_UNIT_SECONDS = 20;
const MEMBER_START_MS = 22000;
const MEMBER_START_DESCRIPTION = "qorpera member desktop start";
export function companyMachineMemberStartCommand(
	bootId: string,
	options: { seconds?: number; path?: string; slice?: string } = {},
): string[] {
	return [
		"/usr/bin/systemd-run",
		"--quiet",
		"--wait",
		"--collect",
		"--expand-environment=no",
		`--slice=${options.slice ?? "qorpera-machine.slice"}`,
		"-p",
		`RuntimeMaxSec=${options.seconds ?? MEMBER_START_UNIT_SECONDS}`,
		"-p",
		"KillMode=control-group",
		"-p",
		"KillSignal=SIGKILL",
		`--description=${MEMBER_START_DESCRIPTION}`,
		`--setenv=PATH=${options.path ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}`,
		"--setenv=HOME=/root",
		"--setenv=LANG=C.UTF-8",
		"--setenv=USER=root",
		"--",
		"/bin/sh",
		"-c",
		COMPANY_MACHINE_MEMBER_START,
		bootId,
	];
}
const MEMBER_START_EXITS: Readonly<Record<number, CompanyMachineMemberStartOutcome>> = Object.freeze({
	0: { outcome: "started" },
	92: { outcome: "running" },
	3: { refused: "DESKTOP_MACHINE_TOO_SMALL" },
	97: { refused: "MACHINE_BOOT_CHANGED" },
	98: { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" },
});
export const COMPANY_MACHINE_MEMBER_OPEN = [
	'{ read -r boot < /proc/sys/kernel/random/boot_id && [ "$boot" = "$0" ]; } || exit 97',
	"command -v desktop >/dev/null 2>&1 || exit 98",
	'dev=$(stat -c %d /company 2>/dev/null) && [ "$dev" != "$(stat -c %d /)" ] || exit 89',
	"path=$(cat; printf x) || exit 1",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own parameter expansion, not a template.
	"path=${path%x}",
	"case $path in '' | *'",
	"'*) exit 91 ;; esac",
	'real=$(realpath -e -- "/company/$path" 2>/dev/null) || exit 91',
	"case $real in /company/*) ;; *) exit 91 ;; esac",
	'desktop open "$real" >/dev/null 2>&1 || exit 1',
].join("\n");
const MEMBER_OPEN_UNIT_SECONDS = 8;
const MEMBER_OPEN_MS = 10000;
const MEMBER_OPEN_DESCRIPTION = "qorpera member desktop open";
const MEMBER_OPEN_WAIT_MS = 3000;
const MEMBER_OPEN_SETTLE_MS = 2000;
export function companyMachineMemberOpenCommand(
	bootId: string,
	options: { seconds?: number; path?: string; slice?: string } = {},
): string[] {
	return [
		"/usr/bin/systemd-run",
		"--quiet",
		"--wait",
		"--pipe",
		"--collect",
		"--expand-environment=no",
		`--slice=${options.slice ?? "qorpera-machine.slice"}`,
		"-p",
		`RuntimeMaxSec=${options.seconds ?? MEMBER_OPEN_UNIT_SECONDS}`,
		"-p",
		"KillMode=control-group",
		"-p",
		"KillSignal=SIGKILL",
		`--description=${MEMBER_OPEN_DESCRIPTION}`,
		`--setenv=PATH=${options.path ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}`,
		"--setenv=HOME=/root",
		"--setenv=LANG=C.UTF-8",
		"--setenv=USER=root",
		"--",
		"/bin/sh",
		"-c",
		COMPANY_MACHINE_MEMBER_OPEN,
		bootId,
	];
}
const MEMBER_OPEN_EXITS: Readonly<Record<number, CompanyMachineMemberStartOutcome>> = Object.freeze({
	0: { outcome: "opened" },
	89: { refused: "DESKTOP_OPEN_NO_FOLDER" },
	91: { refused: "DESKTOP_OPEN_NOT_FOUND" },
	97: { refused: "MACHINE_BOOT_CHANGED" },
	98: { refused: "MACHINE_IMAGE_WITHOUT_SCREEN" },
});
export function memberOpenPathValid(path: unknown): path is string {
	return (
		typeof path === "string" &&
		Buffer.byteLength(path, "utf8") >= 1 &&
		Buffer.byteLength(path, "utf8") <= 500 &&
		!/[\p{Cc}\p{Cs}\\]/u.test(path) &&
		path.split("/").every((piece) => piece !== "" && piece !== "." && piece !== "..")
	);
}
const PASTED = /[^\x20-\x7e]/;
const MEMBER_UNREADABLE = "qorpera.test-machine/member-unreadable";
const MEMBER_HIDDEN = "the screen may show a file of the company folder the member may not read";
const SCREEN_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const LOG_LIMIT_BYTES = 67108864;
const STORAGE_TASK_MS = 5000;
const STARTING_LOOK_MS = 200;
const STARTING_LOOK_LIMIT_MS = 5000;
const BOOT_USABLE = ["/usr/bin/systemctl", "is-active", "--quiet", "basic.target", "network-online.target"];
const BOOT_USABLE_GRACE_MS = 60000;
const DESKTOP_WORD_MS = 2000;
const DESKTOP_WORD_TRIES = 3;
const STARTING_WAKES = 3;
const PASS_FLOOR_MS = 200;
export const COMPANY_MACHINE_PASS_EVERY_MS = 2000;
export const COMPANY_MACHINE_DISK_REPORT_EVERY_MS = 30000;
const DISK_REPORT_MS = 20000;
const PAUSE_MS = 60000;
const UNPAUSE_MS = 15000;
const PAUSED_LOOK_EVERY_MS = 60000;
const PAUSED_LOOK_AGAIN_MS = 10000;
const PAUSED_LOOK_MS = 5000;
const PASS_HOLD_MS = 500;

const FOLDER_ENDED: Readonly<Record<string, string>> = Object.freeze({
	restart_unproven:
		"the executor is restarting the machine because it could not prove what the machine read in /company",
	restart_view_closed: "the executor is restarting the machine because its /company view was closed",
	restart_view_gone:
		"the executor is restarting the machine because the company folder service lost its /company view",
	moved_unchecked: "the machine is moving to a new disk because a command ran on this one before /company was checked",
	moved_starter:
		"the machine is moving to a new disk because the agent or member who started it no longer reads the whole company folder",
	moved_unreadable: "the machine is moving to a new disk because something it read in /company is no longer readable",
	stale: "this boot of the machine is no longer the current one",
});
const FOLDER_VIEWLESS = Object.freeze({
	"old-helper":
		"this machine was made from an earlier image that gets no /company; a new machine has it (start a new machine)",
	refused: "the company folder refused this machine's view",
	closed: "the machine could not mount /company: the company folder closed each view it was handed",
});
const VIEW_NOT_CURRENT = "Folder view machine is not current";
const HELD = Object.freeze({
	ended: "this boot's output stays on the machine: the boot no longer has /company, as `why` says",
	start: "a start shows no output: machine_read shows it once the company folder has released what the machine read",
	unanswered: "the company folder has not said yet whether what the machine read may be shown; read again",
	unproven:
		"the executor cannot prove what the machine read in /company: it restarts the machine, and this boot's output stays on it",
	unreadable:
		"something the machine read in /company is no longer readable: this boot's output stays on it, and the machine moves to a new disk",
	paused: "the company folder is paused; read again later",
	unreleased: "the company folder did not release what the machine read; read again",
	refused:
		"this run could not take in what the machine read in /company: a read is no longer readable to it, or it does not read the whole company folder",
	untaken: "the company folder did not answer this run's take-in of what the machine read; read again",
});

export const COMPANY_MACHINE_HOST_RPCS = [
	"qorpera_admit_executor_machines",
	"qorpera_report_executor_disk",
	"qorpera_list_executor_machines",
	"qorpera_authorize_executor_machine",
	"qorpera_mark_company_machine_running",
	"qorpera_suspend_company_machine",
	"qorpera_release_company_machine",
	"qorpera_record_company_machine_error",
	"qorpera_record_company_machine_commands",
	"qorpera_record_company_machine_stop",
	"qorpera_folder_view_open",
	"qorpera_folder_view_close",
	"qorpera_retire_company_machine",
	"qorpera_folder_test_machine_inherit_reads",
	"qorpera_mark_company_machine_folder_restart",
	"qorpera_folder_member_machine_reads",
	"qorpera_machine_desktop_picture_check",
	"qorpera_machine_desktop_clipboard_cleared",
	"qorpera_member_machine_stream_release",
	"qorpera_folder_home_session_window",
	"qorpera_member_machine_desktop_open_check",
	"qorpera_register_machine_standby",
	"qorpera_unregister_machine_standby",
	"qorpera_sync_machine_standbys",
] as const;

export interface CompanyMachineHostOptions {
	control: { call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> };
	owner: string;
	machineIdSha256: string;
	policy: CompanyMachinePolicy;
	client: Pick<
		LxdTrackedClient,
		| "getInstance"
		| "submitInstanceOperation"
		| "inspectInstanceOperation"
		| "readInstanceFile"
		| "pushInstanceFile"
		| "execInstance"
		| "setInstancePower"
	> &
		Partial<Pick<LxdStandbyClient, "listInstances">> &
		Partial<LxdInstanceExecStreamClient> &
		Partial<LxdInstanceExecPipeClient> &
		Partial<LxdStoragePoolUseClient>;
	folder?: FolderControl;
	journalRoot: string;
	storagePolicy: CloudCodingNasPolicy;
	helperSha256: string;
	previousHelperSha256s?: readonly string[];
	folderHelperSha256s?: readonly string[];
	guestReadyTimeoutMs?: number;
	passHoldMs?: number;
	agentPlug?: AgentPlug;
	codingValueTimeoutMs?: number;
	codingValueClearTimeoutMs?: number;
	accountFillTimeoutMs?: number;
	screenClearTimeoutMs?: number;
	screenTimeoutMs?: number;
	memberLookTimeoutMs?: number;
	memberTypeTimeoutMs?: number;
	memberStartTimeoutMs?: number;
	memberOpenTimeoutMs?: number;
	desktopWordTimeoutMs?: number;
	desktopStreams?: (spec: DesktopRelaySpec, ended: () => void) => WatchedDesktop;
	desktopStartGapMs?: number;
	nodeStartGapMs?: number;
	streamReleaseCacheMs?: number;
	now?: () => number;
	standbyPool?: CompanyMachineStandbyPool;
	pausedMemoryBytes?: number;
	hostMemoryAvailable?: () => Promise<number>;
}

export interface CompanyMachineEntry {
	machineId: string;
	placementId: string;
	retired: boolean;
	binding: LxdCompanyMachineBinding;
	bindingText: string;
	instanceSha256: string;
	desiredState: "running" | "stopped" | "deleted";
	lifetime: "task" | "always-on";
	reserved: boolean;
	asleepSince: string | null;
	removing: boolean;
	released: boolean;
	runningAt: string | null;
	bootId: string | null;
	commands: string[];
	sleepDue: boolean;
	stopDue: boolean;
	removeDue: boolean;
	mayPause?: boolean;
	starter?: unknown;
	timeZone?: unknown;
}
export interface CompanyMachineOutcome {
	placementId: string | null;
	step: "admit" | "start" | "guest" | "stop" | "delete" | "release" | "commands" | "wait";
	state: "done" | "pending" | "not-now" | "failed";
	code?: string;
	folder?: string;
}
export interface CompanyMachineCommandAuthority {
	machineId: string;
	placementId: string;
	commandId: string;
	inputSha256: string;
	bootId?: string | null;
	runId?: string;
	staffAgentId?: string;
	requestedByUserId?: string;
	folderLost?: string | null;
}

export type {
	CompanyMachineAppAuthority,
	CompanyMachineAppHealthResult,
	CompanyMachineAppLogLine,
	CompanyMachineAppLogsRequest,
	CompanyMachineAppLogsResult,
	CompanyMachineAppReloadRequest,
	CompanyMachineAppReloadResult,
	CompanyMachineAppStartRequest,
	CompanyMachineAppStartResult,
	CompanyMachineAppStopResult,
};
export interface CompanyMachineCodingValue {
	placementId: string;
	bootId: string;
	receiptId: string;
	target: Record<string, unknown>;
	desktopGeneration: number;
}
export interface CompanyMachineClipboardClear {
	placementId: string;
	bootId: string;
	desktopGeneration: number;
}
export type CompanyMachineClipboardCleared =
	| { readonly cleared: boolean }
	| { readonly refused: "MACHINE_BOOT_CHANGED" | "MACHINE_IMAGE_WITHOUT_CODING_VALUES" };
export type CompanyMachineCodingValueOutcome =
	| { readonly box: Readonly<Record<string, string>> }
	| { readonly refused: string };
export interface CompanyMachineScreen {
	placementId: string;
	bootId: string;
	runId: string;
	request: Record<string, unknown>;
	desktopGeneration: number;
	clearClipboard?: boolean;
}
export interface CompanyMachineScreenShot {
	readonly header: Readonly<Record<string, unknown>>;
	readonly png: Buffer | null;
	readonly heldBack?: string;
}
export type CompanyMachineScreenOutcome = CompanyMachineScreenShot | { readonly refused: string };
export interface CompanyMachineMemberLook {
	placementId: string;
	bootId: string;
	userId: string;
	keepDesktop: boolean;
	desktopGeneration: number;
}
export type CompanyMachineMemberLookRefusal =
	| "DESKTOP_NOT_RUNNING"
	| "MACHINE_BOOT_CHANGED"
	| "MACHINE_IMAGE_WITHOUT_SCREEN"
	| "DESKTOP_MEMBER_IN_CONTROL";
export type CompanyMachineMemberLookOutcome =
	| { readonly png: Buffer; readonly etag: string }
	| { readonly refused: CompanyMachineMemberLookRefusal }
	| { readonly held: "hidden" | "pending" };
export interface CompanyMachineMemberAct {
	placementId: string;
	bootId: string;
	actionId: string;
	action: Record<string, unknown>;
	seat: number;
	userId: string;
	shared?: boolean;
}
export type CompanyMachineMemberActOutcome =
	| { readonly done: { readonly exitCode: number | null } }
	| { readonly refused: string };
export interface CompanyMachineMemberStream {
	placementId: string;
	bootId: string;
	userId: string;
	generation: number;
	epoch: number | null;
}
export interface CompanyMachineMemberPointer {
	placementId: string;
	bootId: string;
	userId: string;
	generation: number;
	private: boolean;
	x: number;
	y: number;
}
export type CompanyMachineMemberPointerOutcome =
	| { readonly moved: boolean }
	| {
			readonly refused:
				| "DESKTOP_HELD_SINCE"
				| "DESKTOP_CONTROL_ENDED"
				| "DESKTOP_NOT_RUNNING"
				| "MACHINE_BOOT_CHANGED"
				| "MACHINE_IMAGE_WITHOUT_SCREEN";
	  };
export interface CompanyMachineMemberStart {
	placementId: string;
	bootId: string;
	startId: string;
	open?: string;
}
export type CompanyMachineMemberStartOutcome =
	| { readonly outcome: "started" | "running" | "opened" }
	| { readonly refused: string };
type FolderRelease = Pick<CompanyMachineCommandAuthority, "placementId" | "bootId" | "runId">;
type ExecPipe = NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>;
interface MachinePipe extends ExecPipe {
	readonly slept: () => boolean;
}
const BOOT_CHANGED = 97;
const bootChanged = () => ({ exitCode: BOOT_CHANGED, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) });

export interface CompanyMachineAccountFill {
	placementId: string;
	bootId: string;
	receiptId: string;
	desktopGeneration: number;
	target: Record<string, unknown>;
}
export type CompanyMachineAccountFillSeal = (
	publicKey: string,
	signal: AbortSignal,
) => Promise<
	{ readonly box: Readonly<Record<string, string>> } | { readonly refused: { code: string; message: string } }
>;
export type CompanyMachineAccountFillOutcome =
	| { readonly filled: true }
	| { readonly refused: string }
	| { readonly vaultRefused: { readonly code: string; readonly message: string } };

export type CompanyMachineCommand =
	| { action: "start"; commandId: string; inputSha256: string; command: string; timeoutMs: number | null }
	| { action: "read"; read: CloudCodingCommandRead }
	| { action: "cancel"; commandId: string };

function machineRecord(value: unknown, error: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(error);
	return value;
}
function held(receipt: CloudMachineCommandReceipt, offset: number): CloudMachineCommandReceipt {
	const at = Math.min(offset, LOG_LIMIT_BYTES);
	const kept: CloudMachineCommandReceipt = {
		...receipt,
		state: "running",
		exitCode: null,
		output: "",
		truncated: false,
		log: Object.freeze({
			offset: at,
			nextOffset: at,
			totalBytes: at,
			limitBytes: LOG_LIMIT_BYTES,
			limitReached: false,
		}),
	};
	return Object.freeze(kept);
}
function unreleased(boundary: MachineBoundary | undefined): string {
	switch (boundary?.reads) {
		case undefined:
		case "unanswered":
			return HELD.unanswered;
		case "unproven":
			return HELD.unproven;
		case "unreadable":
			return HELD.unreadable;
		case "stopped":
			return HELD.paused;
		default:
			return HELD.unreleased;
	}
}
function noted(boot: BootFolder | undefined, boundary: MachineBoundary | undefined): void {
	if (!boot || !boundary) return;
	for (const viewId of boot.stillNotSaved.keys())
		if (!boundary.views.some((view) => view.viewId === viewId && view.error?.code !== "VIEW_CLOSED"))
			boot.stillNotSaved.delete(viewId);
	for (const view of boundary.views) {
		const paths = view.report?.paths;
		if (!Array.isArray(paths)) continue;
		const lifts = view.report?.refused === "stopped" || view.report?.refused === "run_ended";
		const still: StillNotSaved = { paths: [], more: 0 };
		for (const item of paths as unknown[]) {
			const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
			if (entry.outcome === "saved") continue;
			const kept = entry.kept === true;
			if (kept && (lifts || entry.outcome === "waiting" || entry.outcome === "not_applied")) continue;
			const list = kept ? still.paths : boot.notSaved;
			const shown = list.length < CLOUD_MACHINE_FOLDER_LIMITS.notSaved ? notSavedOf(entry) : undefined;
			if (shown) list.push(shown);
			else if (kept) still.more++;
			else boot.moreNotSaved++;
		}
		if (still.paths.length || still.more) boot.stillNotSaved.set(view.viewId, still);
		else boot.stillNotSaved.delete(view.viewId);
	}
}
function notSavedOf(entry: Record<string, unknown>): CloudMachineFolderNotSaved | undefined {
	const { path, outcome, reason } = entry;
	if (typeof path !== "string" || typeof outcome !== "string") return undefined;
	const tries = [
		...(typeof reason === "string"
			? [{ path, outcome, reason: reason.slice(0, CLOUD_MACHINE_FOLDER_LIMITS.reason) }]
			: []),
		{ path, outcome },
	];
	for (const shown of tries)
		try {
			return parseCloudMachineCommandFolder({ company: "pending", notSaved: [shown] }).notSaved?.[0];
		} catch {}
	return undefined;
}
function errorCode(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	return /^[A-Z][A-Z0-9_]{2,80}(:[A-Z][A-Z0-9_]{0,63})?$/.test(message) ? message : "UNCLASSIFIED";
}
function guestAnswer(content: Buffer): Record<string, unknown> {
	const value = machineRecord(
		JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(content)),
		"COMPANY_MACHINE_GUEST_REPLY_INVALID",
	);
	if (value.schema === "qorpera.machine-guest-refusal/v1")
		throw new Error(
			typeof value.code === "string" && /^[A-Z][A-Z0-9_:]{2,120}$/.test(value.code)
				? value.code
				: "MACHINE_GUEST_REFUSED",
		);
	return value;
}
function screenText(value: unknown, chars: number, bytes = Number.POSITIVE_INFINITY): value is string {
	return (
		typeof value === "string" &&
		[...value].length <= chars &&
		Buffer.byteLength(value) <= bytes &&
		!SCREEN_CONTROL.test(value)
	);
}
function screenOutput(stdout: Buffer): CompanyMachineScreenOutcome {
	const invalid = () => new Error("COMPANY_MACHINE_SCREEN_INVALID");
	const end = stdout.indexOf(0x0a);
	if (end < 0 || end > SCREEN_HEADER_BYTES) throw invalid();
	let header: Record<string, unknown>;
	try {
		header = machineRecord(
			JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(stdout.subarray(0, end))),
			"COMPANY_MACHINE_SCREEN_INVALID",
		);
	} catch {
		throw invalid();
	}
	const keys = Object.keys(header).sort().join();
	if (header.schema === "qorpera.machine-screen-refusal/v1" && keys === "code,schema") {
		if (typeof header.code !== "string" || !/^[A-Z][A-Z0-9_]{2,60}$/.test(header.code) || end + 1 !== stdout.length)
			throw invalid();
		return { refused: header.code };
	}
	const action = header.action;
	const done =
		action && typeof action === "object" && !Array.isArray(action) ? (action as Record<string, unknown>) : null;
	if (
		header.schema !== "qorpera.machine-screen/v1" ||
		keys !== "action,activeWindow,moreWindows,png,schema,started,windows" ||
		typeof header.started !== "boolean" ||
		(action !== null &&
			(!done ||
				!["exitCode,type", "error,exitCode,type"].includes(Object.keys(done).sort().join()) ||
				!SCREEN_VERBS.includes(done.type as string) ||
				(done.exitCode !== null &&
					(!Number.isSafeInteger(done.exitCode) ||
						(done.exitCode as number) < 0 ||
						(done.exitCode as number) > 255)) ||
				(done.error !== undefined && (!screenText(done.error, 300, 300) || done.error === "")))) ||
		(header.activeWindow !== null && !screenText(header.activeWindow, 120)) ||
		!Array.isArray(header.windows) ||
		header.windows.length > 16 ||
		header.windows.some((title) => !screenText(title, 120)) ||
		!Number.isSafeInteger(header.moreWindows) ||
		(header.moreWindows as number) < 0 ||
		(header.moreWindows as number) > 100000 ||
		!Number.isSafeInteger(header.png) ||
		(header.png as number) < 0 ||
		(header.png as number) > SCREEN_PNG_BYTES ||
		stdout.length !== end + 1 + (header.png as number)
	)
		throw invalid();
	if (header.png === 0) return Object.freeze({ header: Object.freeze({ ...header }), png: null });
	const png = Buffer.from(stdout.subarray(end + 1));
	if (!screenPicture(png)) throw invalid();
	return Object.freeze({ header: Object.freeze({ ...header }), png });
}
function screenPicture(png: Buffer): boolean {
	return (
		png.length >= 33 &&
		png.length <= SCREEN_PNG_BYTES &&
		png.subarray(0, 8).equals(PNG_SIGNATURE) &&
		png.readUInt32BE(8) === 13 &&
		png.toString("latin1", 12, 16) === "IHDR" &&
		png.readUInt32BE(16) >= 1 &&
		png.readUInt32BE(16) <= SCREEN_MAX_WIDTH &&
		png.readUInt32BE(20) >= 1 &&
		png.readUInt32BE(20) <= SCREEN_MAX_HEIGHT
	);
}
function entry(value: unknown): CompanyMachineEntry {
	const e = machineRecord(value, "COMPANY_MACHINE_LIST_INVALID");
	if (
		e.schema !== "qorpera.company-machine-state/v2" ||
		![e.machineId, e.placementId].every((id) => typeof id === "string" && UUID_PATTERN.test(id)) ||
		typeof e.bindingText !== "string" ||
		typeof e.instanceSha256 !== "string" ||
		!SHA.test(e.instanceSha256) ||
		!["running", "stopped", "deleted"].includes(e.desiredState as string) ||
		!["task", "always-on"].includes(e.lifetime as string) ||
		![e.retired, e.reserved, e.removing, e.released, e.sleepDue, e.stopDue, e.removeDue].every(
			(flag) => typeof flag === "boolean",
		) ||
		(e.bootId !== null && (typeof e.bootId !== "string" || !UUID_PATTERN.test(e.bootId))) ||
		(e.mayPause !== undefined && typeof e.mayPause !== "boolean") ||
		!Array.isArray(e.commands) ||
		e.commands.length > 64 ||
		e.commands.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))
	)
		throw new Error("COMPANY_MACHINE_LIST_INVALID");
	return e as unknown as CompanyMachineEntry;
}

export class LxdCompanyMachineHost {
	readonly #options: CompanyMachineHostOptions;
	readonly #policy: Readonly<CompanyMachinePolicy>;
	readonly #storage: CodingNasStorage;
	readonly #work = new Map<string, Promise<unknown>>();
	#storageWork: Promise<unknown> = Promise.resolve();
	readonly #placements = new PlacementRuntimeRegistry<CompanyMachineEntry>();
	readonly #looking = new Set<string>();
	readonly #stepping = new Set<string>();
	#stepEnds = 0;
	#listed: readonly CompanyMachineEntry[] = [];
	#diskReadAt = Number.NEGATIVE_INFINITY;
	readonly #diskReader?: CompanyMachineDiskReader;
	#diskReport?: Promise<void>;
	readonly #late: CompanyMachineOutcome[] = [];
	#woken = false;
	#ending: (() => void) | undefined;
	readonly #listeners = new Map<string, Set<() => void>>();
	#nodeStreamStart = 0;
	readonly #delivering = new Map<string, number>();
	readonly #looks = new Set<Set<string>>();
	readonly #closing = new Map<string, Promise<MachineBoundary | undefined>>();
	readonly #daemon: MachineGuestDaemonPool;
	readonly #screenDaemon: MachineGuestDaemonPool;
	readonly #generation = Math.floor(Date.now() / 1000);
	readonly #paused: PausedMachineMemory;
	readonly #sleeps = new Map<string, number>();
	#pausing: Promise<unknown> = Promise.resolve();
	#pausedLook?: Promise<void>;
	#pausedLookDue = Number.NEGATIVE_INFINITY;
	#pausesKnown = false;
	readonly #movedSinceLook = new Set<string>();
	#powerOffDue: ReadonlySet<string> = new Set();
	readonly #appSupervisor: CompanyMachineAppSupervisor;
	constructor(options: CompanyMachineHostOptions) {
		if (
			!/^[A-Za-z0-9_.:-]{1,120}$/.test(options.owner) ||
			!SHA.test(options.machineIdSha256) ||
			!SHA.test(options.helperSha256) ||
			(options.previousHelperSha256s ?? []).some((sha) => !SHA.test(sha)) ||
			(options.folderHelperSha256s ?? []).some((sha) => !options.previousHelperSha256s?.includes(sha)) ||
			new Set(options.folderHelperSha256s).size !== (options.folderHelperSha256s ?? []).length ||
			resolve(options.journalRoot) !== options.journalRoot ||
			(options.folder !== undefined && typeof options.client.execInstanceStream !== "function")
		)
			throw new Error("COMPANY_MACHINE_HOST_CONFIGURATION_INVALID");
		this.#policy = parseCompanyMachinePolicy(options.policy);
		this.#paused = new PausedMachineMemory(options.pausedMemoryBytes);
		if (this.#paused.limitBytes > 0 && !options.client.listInstances)
			throw new Error("COMPANY_MACHINE_HOST_CONFIGURATION_INVALID");
		this.#storage = createCodingNasStorage(parseCloudCodingNasPolicy(options.storagePolicy));
		const client = options.client;
		if (typeof client.readStorageVolumeUse === "function" && typeof client.readStoragePoolSpace === "function")
			this.#diskReader = new CompanyMachineDiskReader({
				client: {
					readStorageVolumeUse: client.readStorageVolumeUse.bind(client),
					readStoragePoolSpace: client.readStoragePoolSpace.bind(client),
				},
				pool: this.#policy.storagePool,
				...(options.now ? { now: options.now } : {}),
			});
		if (options.journalRoot !== this.#storage.controlPath) throw new Error("COMPANY_MACHINE_JOURNAL_NOT_ON_NAS");
		this.#daemon = new MachineGuestDaemonPool({
			client: client as LxdInstanceExecPipeClient,
			helperPath: PATHS.helper,
			connectTimeoutMs: 2500,
			onEvent: () => this.wake(),
		});
		this.#screenDaemon = new MachineGuestDaemonPool({
			client: client as LxdInstanceExecPipeClient,
			helperPath: COMPANY_MACHINE_SCREEN_HELPER,
			connectTimeoutMs: 2500,
			schema: SCREEN_DAEMON_SCHEMA,
			maxFrameBytes: SCREEN_DAEMON_MAX_FRAME_BYTES,
		});
		this.#options = Object.freeze({ ...options });
		this.#appSupervisor = new CompanyMachineAppSupervisor({
			project: this.#policy.project,
			client: this.#options.client,
			onBootShell: ON_BOOT,
			currentBoot: (placementId) => this.#placements.currentBoot(placementId),
			sleptSince: (placementId) => this.#sleptSince(placementId),
			checkFolder: (authority, signal) => this.#checkAppFolder(authority, signal),
		});
	}

	placementStateCounts(): { readonly placements: number; readonly endings: number; readonly endedAt: number } {
		return this.#placements.counts();
	}

	async #call(method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		return withTimeoutScope(signal, 10000, (checked) => this.#options.control.call(method, args, checked));
	}
	async #exclusive<T>(placementId: string, use: () => Promise<T>): Promise<T> {
		const previous = this.#work.get(placementId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(use);
		this.#work.set(placementId, next);
		try {
			return await next;
		} finally {
			if (this.#work.get(placementId) === next) this.#work.delete(placementId);
		}
	}
	async #storageTask<T>(use: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
		const bound = new AbortController();
		const work = this.#storageWork
			.catch(() => undefined)
			.then(() => {
				signal.throwIfAborted();
				return withTimeoutScope(signal, STORAGE_TASK_MS, (checked) => {
					const onCheckedAbort = () => bound.abort(checked.reason);
					if (checked.aborted) onCheckedAbort();
					else checked.addEventListener("abort", onCheckedAbort, { once: true });
					return use(checked).finally(() => {
						checked.removeEventListener("abort", onCheckedAbort);
					});
				});
			});
		this.#storageWork = work;
		let abort: (() => void) | undefined;
		try {
			return await Promise.race([
				work,
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(signal.aborted ? signal.reason : bound.signal.reason);
					if (signal.aborted || bound.signal.aborted) {
						abort();
						return;
					}
					signal.addEventListener("abort", abort, { once: true });
					bound.signal.addEventListener("abort", abort, { once: true });
				}),
			]);
		} finally {
			if (abort) {
				signal.removeEventListener("abort", abort);
				bound.signal.removeEventListener("abort", abort);
			}
		}
	}
	async #journalRoot(signal: AbortSignal): Promise<string> {
		return this.#storageTask(async (checked) => {
			await this.#storage.assertControl(checked);
			await checkDirectory(this.#options.journalRoot);
			const path = join(this.#options.journalRoot, "company-machines");
			await mkdir(path, { mode: 0o700 }).catch((error) => {
				if (!code(error, "EEXIST")) throw error;
			});
			await checkDirectory(path);
			return path;
		}, signal);
	}
	#plan(e: CompanyMachineEntry) {
		const plan = lxdCompanyMachineJournalPlan(e.binding);
		if (
			plan.text !== e.bindingText ||
			plan.instanceSha256 !== e.instanceSha256 ||
			e.binding.machineId !== e.machineId ||
			e.binding.placementId !== e.placementId ||
			e.binding.project !== this.#policy.project ||
			e.binding.providerId !== this.#policy.providerId
		)
			throw new Error("COMPANY_MACHINE_BINDING_DIFFERS");
		return plan;
	}
	#custody(e: CompanyMachineEntry, method: string, signal: AbortSignal, extra: Record<string, unknown> = {}) {
		return this.#call(
			method,
			{
				p_placement_id: e.placementId,
				p_owner: this.#options.owner,
				p_binding_text: e.bindingText,
				p_machine_id_sha256: this.#options.machineIdSha256,
				...extra,
			},
			signal,
		);
	}
	async #authorize(e: CompanyMachineEntry, intent: CodingMachineIntent, signal: AbortSignal): Promise<unknown> {
		const receipt = machineRecord(
			await this.#custody(e, "qorpera_authorize_executor_machine", signal, { p_intent: intent }),
			"COMPANY_MACHINE_AUTHORITY_INVALID",
		);
		if (receipt.state === "refused")
			throw new Error(
				`COMPANY_MACHINE_REFUSED:${
					String(receipt.reason)
						.replace(/[^A-Z0-9_]/g, "")
						.slice(0, 60) || "UNKNOWN"
				}`,
			);
		return receipt;
	}
	async #physical(
		e: CompanyMachineEntry,
		desiredState: "running" | "stopped" | "deleted",
		signal: AbortSignal,
	): Promise<"running" | "stopped" | "absent" | "deleted" | "not-now"> {
		const plan = this.#plan(e);
		const placement = this.#placements.ensure(e.placementId);
		let refused = false;
		const authorize = async (intent: CodingMachineIntent, checked: AbortSignal): Promise<unknown> => {
			try {
				return await this.#authorize(e, intent, checked);
			} catch (error) {
				if (errorCode(error).startsWith("COMPANY_MACHINE_REFUSED:") || error instanceof CodingControlBusy)
					refused = true;
				throw error;
			}
		};
		const reconcile = async (checked: AbortSignal) => {
			for (;;) {
				checked.throwIfAborted();
				let result: Awaited<ReturnType<typeof reconcileCodingMachine>>;
				try {
					result = await reconcileCodingMachine({
						plan,
						journalRoot: await this.#journalRoot(checked),
						desiredState,
						client: this.#options.client,
						authorize,
						signal: checked,
						plug: this.#options.agentPlug,
						...(desiredState === "running" && this.#options.standbyPool
							? {
									claimStandby: async (project, request, claimSignal) => {
										const claim = await this.#options.standbyPool!.claimStandby(
											project,
											request,
											claimSignal,
										);
										if (claim?.started) placement.clockSet = true;
										return claim;
									},
								}
							: {}),
					});
					if (result.state === "paused") {
						await authorize("run", checked);
						await this.#unpause(e, plan, checked);
						continue;
					}
				} catch (error) {
					if (refused) return "not-now";
					throw error;
				}
				if (result.state === "pending") {
					if (desiredState === "running") placement.clockSet = true;
					if (
						!(await waitPendingLxdOperation(
							this.#options.client,
							{ project: plan.project, instanceName: plan.name, operationId: result.pendingOperationId },
							checked,
						))
					) {
						await setTimeout(500, undefined, { signal: checked });
					}
					continue;
				}
				if (result.state === "recovery-required") throw new Error("COMPANY_MACHINE_RECOVERY_REQUIRED");
				if (desiredState === "running" && result.state !== "running")
					throw new Error("COMPANY_MACHINE_RECOVERY_REQUIRED");
				if (desiredState === "running" && e.bootId === null) {
					this.#daemon.reset(plan.project, plan.name);
					this.#screenDaemon.reset(plan.project, plan.name);
				}
				if (desiredState === "stopped" || desiredState === "deleted") {
					this.#daemon.reset(plan.project, plan.name);
					this.#screenDaemon.reset(plan.project, plan.name);
				}
				if (desiredState === "stopped" && result.state !== "stopped" && result.state !== "absent")
					throw new Error("COMPANY_MACHINE_RECOVERY_REQUIRED");
				if (desiredState === "deleted" && result.state !== "deleted" && result.state !== "absent")
					throw new Error("COMPANY_MACHINE_RECOVERY_REQUIRED");
				this.#paused.delete(e.placementId);
				if (this.#pausedLook) this.#movedSinceLook.add(e.placementId);
				return result.state;
			}
		};
		return this.#paused.leaves(e.placementId, desiredState === "running" ? "awake" : "off", () =>
			withTimeoutScope(signal, desiredState === "running" ? 300000 : 120000, reconcile),
		);
	}

	async #unpause(
		e: CompanyMachineEntry,
		plan: { readonly project: string; readonly name: string },
		signal: AbortSignal,
	): Promise<void> {
		const { client } = this.#options;
		try {
			// WHY: SQL still has it running in this boot, so only another boot id is recorded as its next start.
			if (e.bootId !== null) throw new Error("COMPANY_MACHINE_SLEEP_NOT_RECORDED");
			if (e.mayPause !== true) throw new Error("COMPANY_MACHINE_BOOT_DUE");
			await withTimeoutScope(signal, UNPAUSE_MS, async (checked) => {
				await client.setInstancePower(plan.project, plan.name, "unfreeze", checked);
				await setGuestClock(client, plan.project, plan.name, checked, { script: COMPANY_MACHINE_WOKEN });
			});
			this.#placements.ensure(e.placementId).clockSet = true;
		} catch (error) {
			signal.throwIfAborted();
			await this.#stopToBoot(e, plan, errorCode(error), signal);
		}
	}
	async #stopToBoot(
		e: CompanyMachineEntry,
		plan: { readonly project: string; readonly name: string },
		why: string,
		signal: AbortSignal,
	): Promise<void> {
		this.#late.push({
			placementId: e.placementId,
			step: "start",
			state: "pending",
			code: `COMPANY_MACHINE_NOT_UNPAUSED:${why.slice(0, 60)}`,
		});
		await this.#options.client.setInstancePower(plan.project, plan.name, "stop", signal);
	}

	#pause(e: CompanyMachineEntry, signal: AbortSignal): Promise<boolean> {
		const turn = this.#pausing.then(() => this.#pauseNow(e, signal));
		this.#pausing = turn.catch(() => undefined);
		return turn;
	}
	async #pauseNow(e: CompanyMachineEntry, signal: AbortSignal): Promise<boolean> {
		const memoryBytes = e.binding.memoryBytes;
		if (memoryBytes > this.#paused.limitBytes || !(await this.#pausesLooked(signal))) return false;
		if (((await this.#hostShortBytes(this.#listed)) ?? 1) > 0) return false;
		const asleep = new Map(
			this.#listed
				.filter((listed) => listed.desiredState !== "running" && !this.#work.has(listed.placementId))
				.map((listed) => [listed.placementId, listed]),
		);
		const among = new Map([...asleep.keys()].map((placementId) => [placementId, 0]));
		for (const placementId of this.#paused.longestAsleep({ forBytes: memoryBytes, among })) {
			const longer = asleep.get(placementId) as CompanyMachineEntry;
			await this.#exclusive(placementId, async () => {
				if (this.#paused.has(placementId)) await this.#physical(longer, "stopped", signal);
			}).catch(() => signal.throwIfAborted());
		}
		if (this.#paused.bytes + memoryBytes > this.#paused.limitBytes) return false;
		const { project, name } = this.#plan(e);
		const { client } = this.#options;
		this.#sleeps.set(e.placementId, (this.#sleeps.get(e.placementId) ?? 0) + 1);
		this.#paused.add({ placementId: e.placementId, memoryBytes, asleepSince: Date.now() });
		this.#daemon.reset(project, name);
		this.#screenDaemon.reset(project, name);
		try {
			await withTimeoutScope(signal, PAUSE_MS, async (checked) => {
				await client.execInstance(
					project,
					name,
					["/bin/sh", "-c", COMPANY_MACHINE_BEFORE_PAUSE],
					checked,
					PAUSE_MS / 1000,
				);
				await client.setInstancePower(project, name, "freeze", checked);
			});
			return true;
		} catch {
			signal.throwIfAborted();
			this.#paused.delete(e.placementId);
			return false;
		}
	}
	async #hostShortBytes(entries: readonly CompanyMachineEntry[]): Promise<number | undefined> {
		if (!this.#options.hostMemoryAvailable) return 0;
		const available = await this.#options.hostMemoryAvailable().catch(() => undefined);
		if (available === undefined) return undefined;
		const starting = entries.filter(
			(e) => e.desiredState === "running" && e.reserved && e.runningAt === null && !this.#paused.has(e.placementId),
		);
		return (
			starting.reduce((bytes, e) => bytes + e.binding.memoryBytes, HOST_MEMORY_SPARE_BYTES) - Math.max(0, available)
		);
	}
	#startPausedLook(entries: readonly CompanyMachineEntry[], lasting: AbortSignal): void {
		const { client } = this.#options;
		const now = (this.#options.now ?? Date.now)();
		const asleep = entries.filter((e) => e.asleepSince !== null && !e.released);
		if (asleep.length === 0) this.#pausesKnown = true;
		if (
			!client.listInstances ||
			this.#pausedLook ||
			asleep.length === 0 ||
			now < this.#pausedLookDue ||
			(this.#pausesKnown && this.#paused.limitBytes === 0 && this.#paused.size === 0)
		)
			return;
		const still = asleep.filter((e) => !this.#stepping.has(e.placementId));
		this.#movedSinceLook.clear();
		this.#pausedLookDue = now + PAUSED_LOOK_EVERY_MS;
		const look = withTimeoutScope(lasting, PAUSED_LOOK_MS, (checked) =>
			client.listInstances!(this.#policy.project, checked),
		)
			.then((instances) => {
				const frozen = new Set(instances.filter(isPausedInstance).map((instance) => instance.name));
				for (const e of still) {
					if (this.#movedSinceLook.has(e.placementId)) continue;
					if (!frozen.has(lxdCompanyMachineName(e.placementId))) this.#paused.delete(e.placementId);
					else if (!this.#paused.has(e.placementId)) {
						this.#paused.add({
							placementId: e.placementId,
							memoryBytes: e.binding.memoryBytes,
							asleepSince: Date.parse(e.asleepSince as string),
						});
						this.wake();
					}
				}
				this.#pausesKnown = true;
			})
			.catch(() => {
				this.#pausedLookDue = now + PAUSED_LOOK_AGAIN_MS;
			})
			.finally(() => {
				this.#pausedLook = undefined;
			});
		this.#pausedLook = look;
	}
	async #pausesLooked(signal: AbortSignal): Promise<boolean> {
		if (!this.#pausesKnown && this.#pausedLook) await awaitRaceAbort(this.#pausedLook, signal);
		return this.#pausesKnown;
	}
	async #pausedTooMany(entries: readonly CompanyMachineEntry[]): Promise<ReadonlySet<string>> {
		const shortBytes = await this.#hostShortBytes(entries);
		const asleep = entries.filter((e) => e.asleepSince !== null && !e.released && !this.#stepping.has(e.placementId));
		const among = new Map(
			asleep.map((e) => [e.placementId, e.mayPause !== true ? 0 : e.desiredState === "running" ? 2 : 1]),
		);
		return new Set([
			...asleep.filter((e) => e.mayPause !== true && this.#paused.has(e.placementId)).map((e) => e.placementId),
			...this.#paused.longestAsleep({ shortBytes, among }),
		]);
	}
	async #powerOff(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		const state = await this.#physical(e, "stopped", signal);
		return { placementId: e.placementId, step: "stop", state: state === "not-now" ? "not-now" : "done" };
	}
	#sleptSince(placementId: string): () => boolean {
		const sleeps = this.#sleeps.get(placementId);
		const asleep = this.#paused.has(placementId);
		return () => asleep || this.#sleeps.get(placementId) !== sleeps;
	}
	#machinePipe(placementId: string): MachinePipe | undefined {
		const pipe = this.#options.client.execInstancePipe?.bind(this.#options.client);
		if (!pipe) return undefined;
		const slept = this.#sleptSince(placementId);
		return Object.assign(
			(...call: Parameters<ExecPipe>): ReturnType<ExecPipe> =>
				slept() ? Promise.resolve(bootChanged()) : pipe(...call),
			{ slept },
		);
	}

	async #helper(
		e: CompanyMachineEntry,
		args: readonly string[],
		signal: AbortSignal,
	): Promise<Record<string, unknown>> {
		return guestAnswer(await this.#ask(e, args, signal));
	}
	async #ask(e: CompanyMachineEntry, args: readonly string[], signal: AbortSignal): Promise<Buffer> {
		const plan = this.#plan(e);
		if (this.#daemon.supported && args.length > 0) {
			try {
				const result = await this.#daemon.request(
					plan.project,
					plan.name,
					{ op: args[0]!, args: args.slice(1) },
					signal,
				);
				return Buffer.from(JSON.stringify(result), "utf8");
			} catch (error) {
				if (signal.aborted) throw error;
				if (error instanceof MachineGuestDaemonRefusal)
					return Buffer.from(
						JSON.stringify({ schema: "qorpera.machine-guest-refusal/v1", code: error.code }),
						"utf8",
					);
				this.#daemon.evict(plan.project, plan.name);
			}
		}
		const nonce = randomUUID();
		await this.#options.client.execInstance(
			plan.project,
			plan.name,
			["/usr/bin/node", PATHS.helper, nonce, ...args],
			signal,
		);
		return this.#reply(plan, nonce, signal);
	}
	async #reply(plan: { project: string; name: string }, nonce: string, signal: AbortSignal): Promise<Buffer> {
		const file = await this.#options.client.readInstanceFile(
			plan.project,
			plan.name,
			`${PATHS.runtime}/replies/${nonce}.json`,
			65536,
			signal,
		);
		return file.content;
	}
	#unready(e: CompanyMachineEntry, error: unknown): CompanyMachineOutcome {
		const state = this.#placements.ensure(e.placementId);
		const known = state.starting;
		const since = known?.since ?? Date.now();
		const starting = {
			since,
			entry: e,
			wakes: known?.wakes ?? 0,
			failing: errorCode(error) === "COMPANY_MACHINE_HELPER_DIFFERS",
			...(known?.answered === undefined ? {} : { answered: known.answered }),
		};
		state.starting = starting;
		if (Date.now() - since < (this.#options.guestReadyTimeoutMs ?? 180000) && !starting.failing)
			return { placementId: e.placementId, step: "guest", state: "pending" };
		starting.failing = true;
		throw error;
	}
	async #desktop(e: CompanyMachineEntry, bootId: string, signal: AbortSignal): Promise<void> {
		await Promise.all([
			this.#desktopWord(e, bootId, COMPANY_MACHINE_DESKTOP_FIGURE, companyMachineDesktopFigure(e.starter), signal),
			this.#desktopWord(
				e,
				bootId,
				COMPANY_MACHINE_DESKTOP_TIME_ZONE,
				companyMachineDesktopTimeZone(e.timeZone),
				signal,
			),
		]);
	}
	async #desktopWord(
		e: CompanyMachineEntry,
		bootId: string,
		path: string,
		word: string | undefined,
		signal: AbortSignal,
	): Promise<void> {
		if (!word) return;
		const state = this.#placements.ensure(e.placementId);
		const words = state.desktopWords ?? new Map();
		state.desktopWords = words;
		const known = words.get(path);
		const same = known?.bootId === bootId && known.word === word ? known : undefined;
		if (same && (same.written || same.tries >= DESKTOP_WORD_TRIES)) return;
		const { project, name } = this.#plan(e);
		let written = false;
		try {
			await withTimeoutScope(signal, this.#options.desktopWordTimeoutMs ?? DESKTOP_WORD_MS, (checked) =>
				this.#options.client.pushInstanceFile(project, name, path, `${word}\n`, 0o644, checked),
			);
			written = true;
		} catch {}
		words.set(path, { bootId, word, written, tries: (same?.tries ?? 0) + 1 });
	}
	async #guest(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		const plan = this.#plan(e);
		const verifyHelper = async (): Promise<string> => {
			const helper = await this.#options.client.readInstanceFile(
				plan.project,
				plan.name,
				PATHS.helper,
				65536,
				signal,
			);
			const sha = createHash("sha256").update(helper.content).digest("hex");
			if (sha !== this.#options.helperSha256 && !(this.#options.previousHelperSha256s ?? []).includes(sha))
				throw new Error("COMPANY_MACHINE_HELPER_DIFFERS");
			return sha;
		};
		const placement = this.#placements.ensure(e.placementId);
		const cachedHelper = e.bootId !== null ? placement.verifiedHelper : undefined;
		const folder = this.#options.folder;
		if (
			e.bootId !== null &&
			cachedHelper?.bootId === e.bootId &&
			cachedHelper.supportsHeartbeat &&
			!this.#ended(e.placementId, e.bootId) &&
			(!folder || (placement.folder?.bootId === e.bootId && placement.folder.state !== "pending"))
		) {
			const fastOutcome = await this.#steadyHeartbeat(e, e.bootId, placement.folder, signal);
			if (fastOutcome !== undefined) return fastOutcome;
		}
		let prepared: Record<string, unknown>;
		let helperSha256: string;
		try {
			if (cachedHelper && cachedHelper.bootId === e.bootId) {
				prepared = await this.#helper(e, ["prepare", e.machineId, String(this.#generation)], signal);
				if (prepared.bootId === cachedHelper.bootId) {
					helperSha256 = cachedHelper.sha256;
				} else {
					placement.verifiedHelper = undefined;
					helperSha256 = await verifyHelper();
				}
			} else {
				helperSha256 = await verifyHelper();
				prepared = await this.#helper(e, ["prepare", e.machineId, String(this.#generation)], signal);
			}
		} catch (error) {
			return this.#unready(e, error);
		}
		if (
			prepared.schema !== "qorpera.machine-guest/v1" ||
			prepared.machineId !== e.machineId ||
			typeof prepared.bootId !== "string" ||
			!UUID_PATTERN.test(prepared.bootId)
		)
			throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
		placement.verifiedHelper = {
			bootId: prepared.bootId,
			sha256: helperSha256,
			supportsHeartbeat:
				prepared.heartbeat === true &&
				!(cachedHelper?.bootId === prepared.bootId && cachedHelper.supportsHeartbeat === false),
		};
		placement.pageBytes =
			Number.isSafeInteger(prepared.pageBytes) && (prepared.pageBytes as number) >= 4
				? Math.min(prepared.pageBytes as number, CLOUD_CODING_COMMAND_PAGE_BYTES)
				: CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES;
		const bootId = prepared.bootId;
		const over = this.#placements.getEnding(e.placementId, bootId);
		if (over) {
			placement.starting = undefined;
			if (over.by === "restart") {
				await this.#mark(e, bootId, over.cause, signal);
				await this.#reboot(e, signal);
			}
			return { placementId: e.placementId, step: "commands", state: "done", folder: over.code };
		}
		let leased: Buffer;
		try {
			leased = await this.#ask(e, ["refresh-lease", String(COMPANY_MACHINE_LEASE_MS)], signal);
		} catch (error) {
			return this.#unready(e, error);
		}
		if (e.bootId !== prepared.bootId && !(await this.#usable(e, signal))) {
			const known = placement.starting;
			const answered = known?.answered ?? Date.now();
			if (Date.now() - answered < BOOT_USABLE_GRACE_MS) {
				placement.starting = {
					since: known?.since ?? answered,
					entry: e,
					wakes: known?.wakes ?? 0,
					failing: false,
					answered,
				};
				return { placementId: e.placementId, step: "guest", state: "pending" };
			}
		}
		if (e.bootId !== bootId && !placement.clockSet) {
			try {
				await setGuestClock(this.#options.client, plan.project, plan.name, signal);
				placement.clockSet = true;
			} catch (error) {
				return this.#unready(e, error);
			}
		}
		placement.starting = undefined;
		const lease = guestAnswer(leased);
		if (lease.schema !== "qorpera.machine-guest-lease-receipt/v1" || lease.bootId !== bootId)
			throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
		if (e.bootId !== bootId) {
			if (folder && e.runningAt !== null && e.bootId !== null) await this.#endFolder(e, e.bootId, signal, true);
			else if (folder) {
				await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
					folder.restarted(e.placementId, checked).catch(() => undefined),
				);
			}
			await this.#desktop(e, bootId, signal);
			const marked = machineRecord(
				await this.#custody(e, "qorpera_mark_company_machine_running", signal, { p_boot_id: bootId }),
				"COMPANY_MACHINE_RUNNING_INVALID",
			);
			if (marked.state === "kept" && marked.reason === "MACHINE_BOOT_DUE") {
				await this.#stopToBoot(e, plan, "COMPANY_MACHINE_BOOT_DUE", signal);
				if ((await this.#physical(e, "running", signal)) === "not-now")
					return { placementId: e.placementId, step: "start", state: "not-now" };
				return this.#guest(e, signal);
			}
			if (marked.state !== "running") return { placementId: e.placementId, step: "guest", state: "not-now" };
			placement.guest = undefined;
			if (!folder) return { placementId: e.placementId, step: "start", state: "done" };
			const f: BootFolder = {
				bootId,
				state: "pending",
				known: true,
				handed: false,
				views: new Set(),
				opens: 0,
				asked: true,
				held: false,
				windows: new Map(),
				homes: new Map(),
				homeChannels: new Map(),
				notSaved: [],
				moreNotSaved: 0,
				stillNotSaved: new Map(),
			};
			placement.folder = f;
			return {
				placementId: e.placementId,
				step: "start",
				state: "done",
				folder: await this.#settle(e, f, helperSha256, signal),
			};
		}
		await this.#desktop(e, bootId, signal);
		let settled: string | undefined;
		let f: BootFolder | undefined;
		if (folder) {
			f = placement.folder;
			if (f?.bootId !== bootId) {
				f = {
					bootId,
					state: "pending",
					known: false,
					handed: false,
					views: new Set(),
					opens: 0,
					asked: false,
					held: false,
					windows: new Map(),
					homes: new Map(),
					homeChannels: new Map(),
					notSaved: [],
					moreNotSaved: 0,
					stillNotSaved: new Map(),
				};
				placement.folder = f;
			}
			if (f.state === "pending") {
				settled = await this.#settle(e, f, helperSha256, signal);
				if (this.#ended(e.placementId, bootId))
					return { placementId: e.placementId, step: "commands", state: "done", folder: settled };
			}
		}
		const watching = f?.state === "open" && settled === undefined ? f : undefined;
		if (watching) await this.#reopen(e, watching, signal);
		const look = await this.#ends(e, bootId, () => this.#look(e, bootId, signal), signal);
		if (this.#ended(e.placementId, bootId)) return { placementId: e.placementId, step: "commands", state: "done" };
		await this.#record(e, bootId, look, signal);
		let watched: string | undefined;
		if (f?.unreadable) watched = await this.#retire(e, f, "unreadable", signal);
		else if (watching) watched = await this.#watch(e, watching, look.boundary, signal);
		const said = watched ?? settled;
		return {
			placementId: e.placementId,
			step: "commands",
			state: "done",
			...(said === undefined ? {} : { folder: said }),
		};
	}
	async #steadyHeartbeat(
		e: CompanyMachineEntry,
		bootId: string,
		f: BootFolder | undefined,
		signal: AbortSignal,
	): Promise<CompanyMachineOutcome | undefined> {
		const placement = this.#placements.ensure(e.placementId);
		const watching = f?.state === "open" ? f : undefined;
		if (watching) await this.#reopen(e, watching, signal);
		let fallback = false;
		let rebooted = false;
		let look: { ended: Record<string, unknown>[]; busy: boolean; boundary?: MachineBoundary };
		try {
			look = await this.#ends(
				e,
				bootId,
				async () => {
					const raw = await this.#ask(
						e,
						[
							"heartbeat",
							e.machineId,
							String(this.#generation),
							String(COMPANY_MACHINE_LEASE_MS),
							e.commands.length ? e.commands.join(",") : "-",
						],
						signal,
					);
					let answer: Record<string, unknown>;
					try {
						answer = guestAnswer(raw);
					} catch (error) {
						if (error instanceof Error && error.message === "INVALID_MACHINE_GUEST_ARGUMENTS") {
							if (placement.verifiedHelper) placement.verifiedHelper.supportsHeartbeat = false;
							fallback = true;
							return { ended: [], busy: false };
						}
						throw error;
					}
					if (answer.schema !== "qorpera.machine-heartbeat/v1")
						throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
					const prepared = machineRecord(answer.prepared, "COMPANY_MACHINE_GUEST_REPLY_INVALID");
					if (
						prepared.schema !== "qorpera.machine-guest/v1" ||
						prepared.machineId !== e.machineId ||
						typeof prepared.bootId !== "string" ||
						!UUID_PATTERN.test(prepared.bootId)
					)
						throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
					if (prepared.bootId !== bootId) {
						placement.verifiedHelper = undefined;
						rebooted = true;
						return { ended: [], busy: false };
					}
					const lease = machineRecord(answer.lease, "COMPANY_MACHINE_GUEST_REPLY_INVALID");
					if (lease.schema !== "qorpera.machine-guest-lease-receipt/v1" || lease.bootId !== bootId)
						throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
					placement.pageBytes =
						Number.isSafeInteger(prepared.pageBytes) && (prepared.pageBytes as number) >= 4
							? Math.min(prepared.pageBytes as number, CLOUD_CODING_COMMAND_PAGE_BYTES)
							: CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES;
					placement.starting = undefined;
					const observed = machineRecord(answer.observation, "COMPANY_MACHINE_GUEST_REPLY_INVALID");
					return this.#consumeObservation(e, bootId, observed);
				},
				signal,
			);
		} catch (error) {
			if (error instanceof Error && error.message === "COMPANY_MACHINE_GUEST_REPLY_INVALID") throw error;
			return this.#unready(e, error);
		}
		if (fallback || rebooted) return undefined;
		await this.#desktop(e, bootId, signal);
		if (this.#ended(e.placementId, bootId)) return { placementId: e.placementId, step: "commands", state: "done" };
		await this.#record(e, bootId, look, signal);
		let watched: string | undefined;
		if (f?.unreadable) watched = await this.#retire(e, f, "unreadable", signal);
		else if (watching) watched = await this.#watch(e, watching, look.boundary, signal);
		return {
			placementId: e.placementId,
			step: "commands",
			state: "done",
			...(watched === undefined ? {} : { folder: watched }),
		};
	}
	async #look(
		e: CompanyMachineEntry,
		bootId: string,
		signal: AbortSignal,
	): Promise<{ ended: Record<string, unknown>[]; busy: boolean }> {
		const observed = await this.#helper(e, ["observe", e.commands.length ? e.commands.join(",") : "-"], signal);
		return this.#consumeObservation(e, bootId, observed);
	}
	#consumeObservation(
		e: CompanyMachineEntry,
		bootId: string,
		observed: Record<string, unknown>,
	): { ended: Record<string, unknown>[]; busy: boolean } {
		if (
			observed.schema !== "qorpera.machine-observation/v2" ||
			observed.bootId !== bootId ||
			![observed.at, observed.cpuUsec, observed.ioBytes].every(
				(value) => Number.isSafeInteger(value) && Number(value) >= 0,
			) ||
			!Array.isArray(observed.ended) ||
			observed.ended.length > 64
		)
			throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
		const sample = {
			cpuSeconds: Number(observed.cpuUsec) / 1e6,
			ioBytes: Number(observed.ioBytes),
			at: Number(observed.at),
		};
		const placement = this.#placements.ensure(e.placementId);
		const previous = placement.guest;
		const same = previous?.bootId === bootId ? previous : undefined;
		const busy = !!same && (same.busy || idleRuleBusy(same.sample, sample));
		placement.guest = { bootId, sample, busy };
		const ended = observed.ended
			.map((item) => machineRecord(item, "COMPANY_MACHINE_GUEST_REPLY_INVALID"))
			.filter((item) => typeof item.commandId === "string" && e.commands.includes(item.commandId))
			.map((item) => ({
				commandId: item.commandId,
				state: item.state,
				...(item.state === "succeeded" || item.state === "failed" ? { exitCode: item.exitCode } : {}),
				outputTail: typeof item.outputTail === "string" ? item.outputTail.slice(-4000) : "",
			}));
		return { ended, busy };
	}
	async #record(
		e: CompanyMachineEntry,
		bootId: string,
		look: { ended: unknown[]; busy: boolean },
		signal: AbortSignal,
	): Promise<void> {
		if (!look.ended.length && !look.busy) return;
		await this.#custody(e, "qorpera_record_company_machine_commands", signal, {
			p_boot_id: bootId,
			p_ended: look.ended,
			p_busy: look.busy,
		});
		const kept = this.#placements.get(e.placementId)?.guest;
		if (kept?.bootId === bootId) kept.busy = false;
	}

	async #settle(e: CompanyMachineEntry, f: BootFolder, helperSha256: string, signal: AbortSignal): Promise<string> {
		const folder = this.#options.folder as FolderControl;
		if (
			helperSha256 !== this.#options.helperSha256 &&
			!(this.#options.folderHelperSha256s ?? this.#options.previousHelperSha256s ?? []).includes(helperSha256)
		)
			return this.#viewless(e, f, "old-helper", signal);
		if (!f.asked) {
			let held: string[];
			try {
				const boundary = await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
					folder.boundary(e.placementId, [], checked),
				);
				noted(f, boundary);
				held = boundary.views.map((view) => view.viewId);
			} catch (error) {
				return errorCode(error);
			}
			f.asked = true;
			if (held.length) {
				for (const viewId of held) f.views.add(viewId);
				f.state = "open";
				f.held = true;
				return "FOLDER_HELD";
			}
		}
		if (!f.view) {
			let opened: Record<string, unknown>;
			try {
				opened = machineRecord(
					await this.#call(
						"qorpera_folder_view_open",
						{
							p_environment_id: e.binding.environmentId,
							p_opener: { kind: "platform" },
							p_kind: "test_machine",
							p_anchor: { companyMachineId: e.machineId, placementId: e.placementId, bootId: f.bootId },
						},
						signal,
					),
					"COMPANY_MACHINE_FOLDER_VIEW_INVALID",
				);
			} catch (error) {
				if (!(error instanceof CodingControlRefused)) return errorCode(error);
				if (error.detail === "qorpera.test-machine/new-disk") return this.#retire(e, f, "new-disk", signal);
				f.refusal = error.reason ?? undefined;
				return this.#viewless(e, f, "refused", signal);
			}
			if (
				opened.schema !== "qorpera.folder-view/v1" ||
				typeof opened.viewId !== "string" ||
				!UUID_PATTERN.test(opened.viewId) ||
				typeof opened.pass !== "string" ||
				!PASS.test(opened.pass)
			)
				return "COMPANY_MACHINE_FOLDER_VIEW_INVALID";
			f.view = { viewId: opened.viewId, pass: opened.pass };
			f.opens++;
		}
		f.handed = true;
		f.views.add(f.view.viewId);
		let mount: string;
		try {
			mount = await this.#mount(e, f.view, signal);
		} catch (error) {
			return errorCode(error);
		}
		if (mount === "closed") {
			await this.#closeView(f.view, signal);
			f.view = undefined;
			if (f.opens < FOLDER_OPENS) return "MACHINE_FOLDER_CLOSED";
			return this.#viewless(e, f, "closed", signal);
		}
		f.state = "open";
		if (mount !== "mounted") return "FOLDER_UNANSWERED";
		f.held = true;
		return "FOLDER_MOUNTED";
	}
	async #viewless(
		e: CompanyMachineEntry,
		f: BootFolder,
		reason: NonNullable<BootFolder["reason"]>,
		signal: AbortSignal,
	): Promise<string> {
		const code = reason.toUpperCase().replace("-", "_");
		f.reason = reason;
		if (f.known && !f.handed) {
			let boundary: MachineBoundary;
			try {
				boundary = await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
					(this.#options.folder as FolderControl).boundary(e.placementId, [], checked),
				);
			} catch (error) {
				return errorCode(error);
			}
			noted(f, boundary);
			if (!boundary.views.length && boundary.reads === "released") {
				f.state = "none";
				return `FOLDER_NONE:${code}`;
			}
			for (const view of boundary.views) f.views.add(view.viewId);
		}
		f.state = "open";
		return `FOLDER_FENCED:${code}`;
	}
	async #retire(
		e: CompanyMachineEntry,
		f: BootFolder,
		reason: "new-disk" | "unreadable",
		signal: AbortSignal,
	): Promise<string> {
		let retired: Record<string, unknown>;
		try {
			retired = machineRecord(
				await this.#custody(e, "qorpera_retire_company_machine", signal, { p_boot_id: f.bootId, p_reason: reason }),
				"COMPANY_MACHINE_RETIRE_INVALID",
			);
		} catch (error) {
			return errorCode(error);
		}
		if (retired.state === "kept" && retired.reason === "FOLDER_DISK_USABLE") return "FOLDER_DISK_USABLE";
		let code: string;
		let cause: string;
		if (retired.state === "stale") {
			code = "FOLDER_RETIRE_STALE";
			cause = "stale";
		} else if (
			retired.state === "retired" &&
			retired.placementId === e.placementId &&
			["unchecked", "starter", "unreadable"].includes(retired.reason as string)
		) {
			code = `FOLDER_RETIRED:${String(retired.reason).toUpperCase()}`;
			cause = `moved_${String(retired.reason)}`;
		} else return "COMPANY_MACHINE_RETIRE_INVALID";
		this.#placements.setEnding(e.placementId, f.bootId, { by: "retirement", code, cause });
		return code;
	}
	async #restart(
		e: CompanyMachineEntry,
		f: BootFolder,
		why: "UNPROVEN" | "VIEW_CLOSED" | "VIEW_GONE",
		signal: AbortSignal,
	): Promise<string> {
		const code = `FOLDER_RESTART:${why}`;
		const cause = `restart_${why.toLowerCase()}`;
		this.#placements.setEnding(e.placementId, f.bootId, { by: "restart", code, cause });
		await this.#delivered(e, signal);
		await this.#mark(e, f.bootId, cause, signal);
		await this.#reboot(e, signal);
		return code;
	}
	async #mark(e: CompanyMachineEntry, bootId: string, cause: string, signal: AbortSignal): Promise<void> {
		await this.#custody(e, "qorpera_mark_company_machine_folder_restart", signal, {
			p_boot_id: bootId,
			p_reason: cause.slice("restart_".length),
		}).catch(() => undefined);
	}
	async #delivered(e: CompanyMachineEntry, signal: AbortSignal): Promise<void> {
		await withTimeoutScope(signal, DELIVERY_MS, async (waited) => {
			while (!waited.aborted && [...this.#delivering.keys()].some((key) => key.startsWith(`${e.placementId}/`)))
				await setTimeout(200, undefined, { signal: waited }).catch(() => undefined);
		});
	}
	async #reboot(e: CompanyMachineEntry, signal: AbortSignal): Promise<void> {
		await withTimeoutScope(signal, REBOOT_MS, (checked) =>
			this.#options.client
				.execInstance(
					e.binding.project,
					this.#plan(e).name,
					["/bin/sh", "-c", "systemctl --no-block reboot"],
					checked,
				)
				.catch(() => undefined),
		);
	}
	#ended(placementId: string, bootId: string): boolean {
		return this.#placements.hasEnding(placementId, bootId);
	}
	async #mount(
		e: CompanyMachineEntry,
		view: { viewId: string; pass: string },
		signal: AbortSignal,
	): Promise<"mounted" | "closed" | "unanswered"> {
		const plan = this.#plan(e);
		const payload = JSON.stringify({ environmentId: e.binding.environmentId, ...view });
		let answer: Record<string, unknown> | undefined;
		if (this.#daemon.supported) {
			try {
				const daemonResult = await this.#daemon.request(
					plan.project,
					plan.name,
					{ op: "folder-mount", args: [], stdin: payload },
					signal,
					FOLDER_MOUNT_MS,
				);
				if (isRecord(daemonResult)) answer = daemonResult;
			} catch (error) {
				if (signal.aborted) throw error;
				if (error instanceof MachineGuestDaemonRefusal) throw new Error(error.code);
				this.#daemon.evict(plan.project, plan.name);
			}
		}
		if (!answer) {
			const nonce = randomUUID();
			const client = this.#options.client as LxdInstanceExecStreamClient;
			await client.execInstanceStream(
				plan.project,
				plan.name,
				{
					command: ["/usr/bin/node", PATHS.helper, nonce, "folder-mount"],
					stdin: Buffer.from(payload),
					maxStdoutBytes: 65536,
					maxStderrBytes: 65536,
					timeoutMs: FOLDER_MOUNT_MS,
				},
				signal,
			);
			answer = guestAnswer(await this.#reply(plan, nonce, signal));
		}
		if (
			answer.schema !== "qorpera.machine-guest-folder/v1" ||
			answer.viewId !== view.viewId ||
			(answer.mount !== "mounted" && answer.mount !== "closed" && answer.mount !== "unanswered")
		)
			throw new Error("COMPANY_MACHINE_GUEST_REPLY_INVALID");
		return answer.mount as "mounted" | "closed" | "unanswered";
	}
	async #closeView(view: { viewId: string; pass: string }, signal: AbortSignal): Promise<void> {
		await this.#call("qorpera_folder_view_close", { p_view_id: view.viewId, p_pass: view.pass }, signal).catch(
			() => undefined,
		);
	}
	async #endFolder(
		e: CompanyMachineEntry,
		bootId: string,
		signal: AbortSignal,
		restarted: boolean,
	): Promise<"released" | "unreleased"> {
		const folder = this.#options.folder as FolderControl;
		const placement = this.#placements.get(e.placementId);
		const kept = placement?.folder;
		const f = kept?.bootId === bootId ? kept : undefined;
		let reads: MachineBoundary["reads"] | undefined = f?.state === "none" ? "released" : undefined;
		if (f?.state !== "none") {
			await withTimeoutScope(signal, FINAL_BOUNDARY_MS, async (checked) => {
				try {
					const views = new Set([...(f?.views ?? []), ...(f?.view ? [f.view.viewId] : [])]);
					if (!f?.known || (!views.size && this.#paused.limitBytes > 0)) {
						const held = await folder.boundary(e.placementId, [], checked);
						for (const view of held.views) views.add(view.viewId);
						reads = held.reads;
					}
					if (views.size) {
						reads = undefined;
						reads = (await folder.boundary(e.placementId, [...views].slice(0, 256), checked)).reads;
					}
				} catch {}
			});
			if (f?.view) await this.#closeView(f.view, signal);
		}
		if (restarted) {
			await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
				folder.restarted(e.placementId, checked).catch(() => undefined),
			);
		}
		if (placement) placement.folder = undefined;
		return reads === "released" ? "released" : "unreleased";
	}
	async #ends(
		e: CompanyMachineEntry,
		bootId: string,
		looking: () => Promise<{ ended: Record<string, unknown>[]; busy: boolean }>,
		signal: AbortSignal,
	): Promise<{ ended: Record<string, unknown>[]; busy: boolean; boundary?: MachineBoundary }> {
		const folder = this.#options.folder;
		if (!folder) return looking();
		const touched = new Set<string>();
		this.#looks.add(touched);
		try {
			const look = await looking();
			const keyOf = (item: Record<string, unknown>) => `${e.placementId}/${item.commandId as string}`;
			const stale = (item: Record<string, unknown>) => touched.has(keyOf(item)) || this.#delivering.has(keyOf(item));
			const f = this.#placements.get(e.placementId)?.folder;
			if (f?.bootId === bootId && f.state === "none")
				return { ended: look.ended.filter((item) => !stale(item)), busy: look.busy };
			return await withTimeoutScope(signal, WINDOWS_MS, async (checked) => {
				const ended: Record<string, unknown>[] = [];
				let boundary: MachineBoundary | undefined;
				for (const item of look.ended) {
					if (stale(item)) continue;
					const commandId = item.commandId as string;
					const key = keyOf(item);
					if (f?.bootId === bootId) f.windows.delete(commandId);
					const closing = folder.closeWindow(e.placementId, commandId, checked).catch(() => undefined);
					this.#closing.set(key, closing);
					const answer = await closing;
					if (this.#closing.get(key) === closing) this.#closing.delete(key);
					if (f?.bootId === bootId) noted(f, answer);
					boundary = answer ?? boundary;
					if (answer?.reads === "released") ended.push(item);
				}
				return { ended: ended.filter((item) => !stale(item)), busy: look.busy, ...(boundary ? { boundary } : {}) };
			});
		} finally {
			this.#looks.delete(touched);
		}
	}
	async #reopen(e: CompanyMachineEntry, f: BootFolder, signal: AbortSignal): Promise<void> {
		const folder = this.#options.folder as FolderControl;
		await withTimeoutScope(signal, WINDOWS_MS, async (checked) => {
			const windows = [...f.windows].filter(
				([commandId]) => e.commands.includes(commandId) && !this.#delivering.has(`${e.placementId}/${commandId}`),
			);
			await runLimited(windows, 4, async ([, window]) => {
				if (checked.aborted) return;
				await folder.openWindow(e.placementId, window, checked).catch(() => undefined);
			});
			await runLimited([...f.homes], 4, async ([sessionId, window]) => {
				if (checked.aborted) return;
				await folder.openWindow(e.placementId, window, checked).catch(() => undefined);
				if (!f.homes.has(sessionId))
					noted(f, await folder.closeWindow(e.placementId, sessionId, checked).catch(() => undefined));
			});
		});
	}
	async #watch(
		e: CompanyMachineEntry,
		f: BootFolder,
		given: MachineBoundary | undefined,
		signal: AbortSignal,
	): Promise<string | undefined> {
		let boundary = given;
		if (!boundary)
			try {
				boundary = await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
					(this.#options.folder as FolderControl).boundary(e.placementId, [], checked),
				);
				noted(f, boundary);
			} catch {
				return undefined;
			}
		if (boundary.reads === "unreadable" || boundary.views.some((view) => view.report?.refused === "unreadable"))
			return this.#retire(e, f, "unreadable", signal);
		if (boundary.reads === "unproven") return this.#restart(e, f, "UNPROVEN", signal);
		const own = f.view ? [f.view.viewId] : f.reason ? [] : [...f.views];
		const listed = boundary.views.filter((view) => own.includes(view.viewId));
		if (listed.some((view) => view.error?.code === "VIEW_CLOSED")) return this.#restart(e, f, "VIEW_CLOSED", signal);
		if (listed.length) {
			f.held = true;
			f.missing = undefined;
		} else if (f.held) {
			f.missing ??= Date.now();
			if (Date.now() - f.missing >= FOLDER_GONE_MS) return this.#restart(e, f, "VIEW_GONE", signal);
		}
		return undefined;
	}
	async #stop(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		const kept = this.#placements.get(e.placementId)?.guest;
		const bootId = e.bootId;
		const ended = () => bootId !== null && this.#ended(e.placementId, bootId);
		if (bootId !== null && kept?.bootId === bootId && !ended()) {
			const look = await withTimeoutScope(signal, 30000, (checked) => {
				const looking = () => this.#look(e, bootId, checked).catch(() => ({ ended: [], busy: kept.busy }));
				return this.#ends(e, bootId, looking, signal);
			});
			if (!ended()) await this.#record(e, bootId, look, signal);
		}
		try {
			await this.#authorize(e, "stop", signal);
		} catch (error) {
			if (errorCode(error).startsWith("COMPANY_MACHINE_REFUSED:"))
				return { placementId: e.placementId, step: "stop", state: "not-now" };
			throw error;
		}
		let rests = false;
		if (e.runningAt !== null) {
			const stopped = await withTimeoutScope(signal, 30000, async (stopping) => {
				const answer = await this.#helper(e, ["stop-commands"], stopping).catch(() => undefined);
				if (!answer)
					await this.#options.client
						.execInstance(
							e.binding.project,
							this.#plan(e).name,
							["/bin/sh", "-c", `systemctl stop ${PATHS.slice} docker.service containerd.service; sync`],
							stopping,
						)
						.catch(() => undefined);
				return answer;
			});
			const silent = ended();
			const reads =
				this.#options.folder && e.bootId !== null ? await this.#endFolder(e, e.bootId, signal, false) : "released";
			if (
				stopped &&
				stopped.schema === "qorpera.machine-commands-stopped/v1" &&
				stopped.bootId === e.bootId &&
				Array.isArray(stopped.commands) &&
				stopped.commands.length <= 32 &&
				stopped.commands.every((id) => typeof id === "string" && UUID_PATTERN.test(id)) &&
				typeof stopped.containers === "boolean"
			) {
				await this.#custody(e, "qorpera_record_company_machine_stop", signal, {
					p_boot_id: e.bootId,
					p_commands: silent ? [] : stopped.commands,
					p_containers: stopped.containers,
				});
				rests = e.sleepDue && !e.stopDue && e.mayPause === true && reads === "released" && !silent;
			}
			const current = this.#placements.get(e.placementId);
			if (current) current.guest = undefined;
		}
		const paused = rests && (await this.#pause(e, signal));
		if (!paused && (await this.#physical(e, "stopped", signal)) === "not-now")
			return { placementId: e.placementId, step: "stop", state: "not-now" };
		this.#placements.cleanup(e.placementId);
		if (this.#options.folder && e.bootId !== null) {
			await withTimeoutScope(signal, BOUNDARY_MS, (checked) =>
				this.#options.folder!.restarted(e.placementId, checked).catch(() => undefined),
			);
		}
		const suspended = machineRecord(
			await this.#custody(e, "qorpera_suspend_company_machine", signal),
			"COMPANY_MACHINE_SUSPEND_INVALID",
		);
		return { placementId: e.placementId, step: "stop", state: suspended.state === "suspended" ? "done" : "not-now" };
	}
	async #remove(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		if (!e.released) {
			if (this.#options.folder && e.runningAt !== null && e.bootId !== null)
				await this.#endFolder(e, e.bootId, signal, false);
			await this.#pausesLooked(signal);
			if (this.#paused.has(e.placementId) && (await this.#physical(e, "stopped", signal)) === "not-now")
				return { placementId: e.placementId, step: "delete", state: "not-now" };
			const state = await this.#physical(e, "deleted", signal);
			if (state === "not-now") return { placementId: e.placementId, step: "delete", state: "not-now" };
		}
		const released = machineRecord(
			await this.#custody(e, "qorpera_release_company_machine", signal),
			"COMPANY_MACHINE_RELEASE_INVALID",
		);
		if (released.state !== "released") throw new Error("COMPANY_MACHINE_RELEASE_INVALID");
		this.#placements.cleanup(e.placementId, { dropEndings: true });
		return { placementId: e.placementId, step: "release", state: "done" };
	}
	async #instanceRunning(e: CompanyMachineEntry, signal: AbortSignal): Promise<boolean> {
		const plan = this.#plan(e);
		const instance = await this.#options.client.getInstance(plan.project, plan.name, signal);
		if (!instance) return false;
		plan.assertInstance(instance, "run");
		return instance.status === "Running";
	}
	async #step(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		if (e.released) return this.#remove(e, signal);
		if ((e.stopDue || e.sleepDue) && e.reserved) return this.#stop(e, signal);
		if (e.removeDue && !e.reserved) return this.#remove(e, signal);
		if (e.desiredState === "running" && e.reserved) {
			const state = await this.#physical(e, "running", signal);
			if (state === "not-now" && !(e.runningAt !== null && (await this.#instanceRunning(e, signal))))
				return { placementId: e.placementId, step: "start", state: "not-now" };
			return this.#guest(e, signal);
		}
		if (!e.reserved && this.#powerOffDue.has(e.placementId)) return this.#powerOff(e, signal);
		return { placementId: e.placementId, step: "wait", state: "not-now" };
	}
	async #recordError(
		e: CompanyMachineEntry,
		stage: string,
		errorCodeValue: string | null,
		signal: AbortSignal,
	): Promise<void> {
		await this.#call(
			"qorpera_record_company_machine_error",
			{
				p_placement_id: e.placementId,
				p_owner: this.#options.owner,
				p_machine_id_sha256: this.#options.machineIdSha256,
				p_stage: stage,
				p_code: errorCodeValue,
			},
			signal,
		).catch(() => undefined);
	}

	#startDiskReport(lasting: AbortSignal): void {
		const reader = this.#diskReader;
		const now = (this.#options.now ?? Date.now)();
		if (!reader || this.#diskReport || now - this.#diskReadAt < COMPANY_MACHINE_DISK_REPORT_EVERY_MS) return;
		this.#diskReadAt = now;
		const pool = this.#policy.storagePool;
		const placements: CompanyMachineDiskPlacement[] = [];
		for (const e of this.#listed) {
			if (e.binding.storagePool !== pool) continue;
			try {
				const { project, name } = this.#plan(e);
				placements.push({ placementId: e.placementId, project, name, asleepSince: e.asleepSince });
			} catch {}
		}
		const report = (async () => {
			try {
				await withTimeoutScope(lasting, DISK_REPORT_MS, async (checked) => {
					const reading = await reader.read(placements, checked);
					await this.#call(
						"qorpera_report_executor_disk",
						{
							p_owner: this.#options.owner,
							p_machine_id_sha256: this.#options.machineIdSha256,
							p_report: reading.report,
						},
						checked,
					);
				});
			} catch {}
		})();
		const settled: Promise<void> = report.finally(() => {
			if (this.#diskReport === settled) this.#diskReport = undefined;
		});
		this.#diskReport = settled;
	}

	pass(signal: AbortSignal): Promise<CompanyMachineOutcome[]> {
		return withAbortScope(signal, (scoped) => this.#pass(scoped, signal));
	}
	async #pass(signal: AbortSignal, lasting: AbortSignal): Promise<CompanyMachineOutcome[]> {
		const admission: CompanyMachineOutcome[] = [];
		this.#startDiskReport(lasting);
		for (let admitted = 0; admitted < 8; admitted++) {
			let taken: unknown;
			try {
				taken = await this.#call(
					"qorpera_admit_executor_machines",
					{ p_owner: this.#options.owner, p_machine_id_sha256: this.#options.machineIdSha256, p_limit: 64 },
					signal,
				);
			} catch (error) {
				admission.push({ placementId: null, step: "admit", state: "failed", code: errorCode(error) });
				break;
			}
			if (!Array.isArray(taken) || taken.length === 0) break;
		}
		const asked = this.#stepEnds;
		const listed = await this.#call(
			"qorpera_list_executor_machines",
			{ p_owner: this.#options.owner, p_machine_id_sha256: this.#options.machineIdSha256 },
			signal,
		);
		if (!Array.isArray(listed)) throw new Error("COMPANY_MACHINE_LIST_INVALID");
		const entries = listed.map(entry);
		this.#listed = entries;
		this.#startPausedLook(entries, lasting);
		this.#powerOffDue = this.#paused.size > 0 ? await this.#pausedTooMany(entries) : new Set();
		const outcomes: (CompanyMachineOutcome | undefined)[] = [];
		let over = false;
		const steps = Promise.all(
			entries.map(async (e, index) => {
				if (this.#stepping.has(e.placementId) || (this.#placements.getEndedAt(e.placementId) ?? -1) >= asked)
					return;
				this.#stepping.add(e.placementId);
				try {
					const outcome = await withAbortScope(lasting, (scoped) =>
						this.#exclusive(e.placementId, () => this.#stepped(e, scoped)),
					);
					this.#after(e, outcome);
					if (over) this.#late.push(outcome);
					else outcomes[index] = outcome;
				} finally {
					this.#stepping.delete(e.placementId);
					this.#placements.setEndedAt(e.placementId, this.#stepEnds++);
				}
			}),
		);
		const hold = this.#options.passHoldMs ?? PASS_HOLD_MS;
		if (!Number.isFinite(hold)) await steps;
		else {
			const done = new AbortController();
			await Promise.race([
				steps.finally(() => done.abort()),
				setTimeout(hold, undefined, { signal: done.signal }).catch(() => undefined),
			]);
		}
		over = true;
		const listedIds = new Set(entries.map((item) => item.placementId));
		const activeIds = new Set<string>([...this.#stepping, ...this.#work.keys(), ...this.#looking]);
		for (const key of this.#delivering.keys()) {
			const slash = key.indexOf("/");
			if (slash > 0) activeIds.add(key.slice(0, slash));
		}
		this.#placements.pruneDisappeared(listedIds, activeIds);
		const present = new Set([...listedIds, ...activeIds]);
		this.#paused.keep(present);
		for (const placementId of this.#sleeps.keys()) if (!present.has(placementId)) this.#sleeps.delete(placementId);
		return [
			...this.#late.splice(0),
			...admission,
			...outcomes.filter((outcome): outcome is CompanyMachineOutcome => outcome !== undefined),
		];
	}
	async #stepped(e: CompanyMachineEntry, signal: AbortSignal): Promise<CompanyMachineOutcome> {
		const stage = (step: CompanyMachineOutcome["step"]) =>
			step === "guest" || step === "commands"
				? step === "guest"
					? "guest"
					: "commands"
				: step === "wait"
					? "start"
					: step;
		try {
			const outcome = await this.#step(e, signal);
			if (outcome.state === "done" && outcome.step !== "commands")
				await this.#recordError(e, stage(outcome.step), null, signal);
			return outcome;
		} catch (error) {
			const step: CompanyMachineOutcome["step"] =
				e.released || (e.removeDue && !e.reserved)
					? "delete"
					: (e.stopDue || e.sleepDue) && e.reserved
						? "stop"
						: "start";
			if (error instanceof CodingControlBusy)
				return {
					placementId: e.placementId,
					step,
					state: "not-now" as const,
					code: "CODING_CONTROL_BUSY",
				};
			const failed = errorCode(error);
			await this.#recordError(e, stage(step), failed, signal);
			return { placementId: e.placementId, step, state: "failed" as const, code: failed };
		}
	}
	#after(e: CompanyMachineEntry, outcome: CompanyMachineOutcome): void {
		if (outcome.state !== "done" || outcome.step === "commands") return;
		for (const tell of [...(this.#listeners.get(e.machineId) ?? [])]) tell();
		if (outcome.step === "stop" || outcome.step === "release") this.wake();
	}

	wake(): void {
		this.#woken = true;
		this.#ending?.();
	}
	changed(machineId: string, signal: AbortSignal): Promise<boolean> {
		this.wake();
		return new Promise((settle) => {
			if (signal.aborted) return settle(false);
			const listeners = this.#listeners.get(machineId) ?? new Set<() => void>();
			this.#listeners.set(machineId, listeners);
			const finish = (answer: boolean): void => {
				signal.removeEventListener("abort", left);
				listeners.delete(told);
				if (!listeners.size && this.#listeners.get(machineId) === listeners) this.#listeners.delete(machineId);
				settle(answer);
			};
			const told = (): void => finish(true);
			const left = (): void => finish(false);
			listeners.add(told);
			signal.addEventListener("abort", left, { once: true });
		});
	}
	async pause(ms: number, signal: AbortSignal): Promise<void> {
		const started = Date.now();
		const deadline = started + ms;
		const earliest = started + Math.min(PASS_FLOOR_MS, ms);
		while (!signal.aborted) {
			const now = Date.now();
			if (now >= deadline || (this.#woken && now >= earliest)) break;
			if (!this.#woken) this.#lookAtStarting(signal);
			await new Promise<void>((settle) => {
				const end = (): void => {
					clearTimeout(timer);
					signal.removeEventListener("abort", end);
					this.#ending = undefined;
					settle();
				};
				const wait = this.#woken
					? earliest - now
					: this.#placements.hasStarting()
						? Math.min(STARTING_LOOK_MS, deadline - now)
						: deadline - now;
				const timer = globalThis.setTimeout(end, Math.max(0, wait));
				signal.addEventListener("abort", end, { once: true });
				this.#ending = end;
			});
		}
		this.#woken = false;
	}
	async run(
		signal: AbortSignal,
		log: (outcomes: CompanyMachineOutcome[] | { failed: string }) => void,
	): Promise<void> {
		while (!signal.aborted) {
			try {
				log(await this.pass(signal));
			} catch (error) {
				if (!signal.aborted) log({ failed: errorCode(error) });
			}
			await this.pause(COMPANY_MACHINE_PASS_EVERY_MS, signal);
		}
	}
	#lookAtStarting(signal: AbortSignal): void {
		const limit = this.#options.guestReadyTimeoutMs ?? 180000;
		for (const [placementId, starting] of this.#placements.startingEntries()) {
			if (
				starting.failing ||
				starting.wakes >= STARTING_WAKES ||
				Date.now() - starting.since >= limit ||
				this.#looking.has(placementId) ||
				this.#stepping.has(placementId)
			)
				continue;
			this.#looking.add(placementId);
			void withTimeoutScope(signal, STARTING_LOOK_LIMIT_MS, (checked) => this.#bootUsable(starting.entry, checked))
				.then((usable) => {
					if (!usable || this.#placements.get(placementId)?.starting !== starting) return;
					starting.wakes++;
					this.wake();
				})
				.finally(() => this.#looking.delete(placementId));
		}
	}
	async #bootUsable(e: CompanyMachineEntry, signal: AbortSignal): Promise<boolean> {
		try {
			const { project, name } = this.#plan(e);
			await this.#options.client.readInstanceFile(project, name, PATHS.helper, 65536, signal);
			await this.#options.client.execInstance(
				project,
				name,
				BOOT_USABLE,
				signal,
				Math.ceil(STARTING_LOOK_LIMIT_MS / 1000),
			);
			return true;
		} catch {
			return false;
		}
	}
	async #usable(e: CompanyMachineEntry, signal: AbortSignal): Promise<boolean> {
		try {
			const { project, name } = this.#plan(e);
			await withTimeoutScope(signal, STARTING_LOOK_LIMIT_MS, (checked) =>
				this.#options.client.execInstance(
					project,
					name,
					BOOT_USABLE,
					checked,
					Math.ceil(STARTING_LOOK_LIMIT_MS / 1000),
				),
			);
			return true;
		} catch {
			signal.throwIfAborted();
			return false;
		}
	}
	async settled(): Promise<void> {
		await Promise.allSettled([...this.#work.values(), this.#diskReport, this.#pausedLook]);
	}

	close(): void {
		this.#daemon.closeAll();
		this.#screenDaemon.closeAll();
	}
	async codingValue(run: CompanyMachineCodingValue, signal: AbortSignal): Promise<CompanyMachineCodingValueOutcome> {
		const pipe = this.#machinePipe(run.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_CODING_VALUE_UNAVAILABLE");
		if (
			![run.placementId, run.bootId, run.receiptId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(run.desktopGeneration) ||
			run.desktopGeneration < 0
		)
			throw new Error("COMPANY_MACHINE_CODING_VALUE_INVALID");
		if (!this.#holdDesktop(run.placementId)) {
			if (!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal)))
				return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			if (!(await this.#holdDesktopWithin(run.placementId, CODING_VALUE_WAIT_MS, signal)))
				throw new Error("COMPANY_MACHINE_CODING_VALUE_BUSY");
		}
		let ended = true;
		try {
			if (!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal)))
				return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			ended = false;
			let clean = false;
			try {
				const outcome = await this.#runCodingValue(pipe, run, signal);
				clean = true;
				if ("box" in outcome && !(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal)))
					return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
				return outcome;
			} finally {
				if (!clean) await this.#clearCodingValue(pipe, run);
				ended = clean;
			}
		} finally {
			this.#releaseDesktop(run.placementId, ended);
		}
	}
	async #runCodingValue(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: CompanyMachineCodingValue,
		signal: AbortSignal,
	): Promise<CompanyMachineCodingValueOutcome> {
		const result = await withTimeoutScope(signal, this.#options.codingValueTimeoutMs ?? CODING_VALUE_MS, (checked) =>
			pipe(
				this.#policy.project,
				lxdCompanyMachineName(run.placementId),
				{
					command: [
						"/bin/sh",
						"-c",
						CODING_VALUE_ON_BOOT,
						run.bootId,
						"/usr/bin/node",
						COMPANY_MACHINE_CODING_VALUE_HELPER,
					],
					environment: {},
					cwd: "/",
					stdin: Buffer.from(JSON.stringify(run.target), "utf8"),
					maxStdoutBytes: CODING_VALUE_OUTPUT_BYTES,
					stderrTailBytes: 0,
				},
				checked,
			),
		);
		if (result.exitCode === 97) return { refused: "MACHINE_BOOT_CHANGED" };
		if (result.exitCode === 98) return { refused: "MACHINE_IMAGE_WITHOUT_CODING_VALUES" };
		if (result.exitCode !== 0) throw new Error("COMPANY_MACHINE_CODING_VALUE_FAILED");
		let output: Record<string, unknown>;
		try {
			output = machineRecord(
				JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(result.stdout)),
				"COMPANY_MACHINE_CODING_VALUE_INVALID",
			);
		} catch {
			throw new Error("COMPANY_MACHINE_CODING_VALUE_INVALID");
		}
		const keys = Object.keys(output).sort().join();
		if (output.schema === "qorpera.machine-coding-value-refusal/v1" && keys === "code,schema") {
			if (typeof output.code !== "string" || !/^[A-Z][A-Z0-9_]{2,60}$/.test(output.code))
				throw new Error("COMPANY_MACHINE_CODING_VALUE_INVALID");
			return { refused: output.code };
		}
		const box = output.box;
		if (
			output.schema !== "qorpera.machine-coding-value-box/v1" ||
			keys !== "box,schema" ||
			!box ||
			typeof box !== "object" ||
			Array.isArray(box) ||
			Object.keys(box).sort().join() !== "ciphertext,ephemeralPublicKey,iv,schema,tag" ||
			Object.values(box).some((part) => typeof part !== "string" || !/^[A-Za-z0-9_./-]{1,8192}$/.test(part))
		)
			throw new Error("COMPANY_MACHINE_CODING_VALUE_INVALID");
		return { box: Object.freeze({ ...(box as Record<string, string>) }) };
	}
	async #clearCodingValue(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: Pick<CompanyMachineCodingValue, "placementId" | "bootId">,
		failed = "COMPANY_MACHINE_CODING_VALUE_CLEAR_FAILED",
	): Promise<"cleared" | "boot" | "image" | "failed"> {
		try {
			const cleared = await withTimeoutScope(
				undefined,
				this.#options.codingValueClearTimeoutMs ?? CODING_VALUE_CLEAR_MS,
				(checked) =>
					pipe(
						this.#policy.project,
						lxdCompanyMachineName(run.placementId),
						{
							command: [
								"/bin/sh",
								"-c",
								CODING_VALUE_ON_BOOT,
								run.bootId,
								"/usr/bin/node",
								COMPANY_MACHINE_CODING_VALUE_HELPER,
								"--clear-only",
							],
							environment: {},
							cwd: "/",
							maxStdoutBytes: 4096,
							stderrTailBytes: 0,
						},
						checked,
					),
			);
			if (cleared.exitCode === 97) return "boot";
			if (
				cleared.exitCode !== 0 ||
				new TextDecoder("utf8", { fatal: true }).decode(cleared.stdout).trim() !==
					JSON.stringify({ schema: "qorpera.machine-coding-value-cleared/v1" })
			)
				throw new Error(cleared.exitCode === 98 ? "image" : failed);
			return "cleared";
		} catch (error) {
			console.error(failed);
			return error instanceof Error && error.message === "image" ? "image" : "failed";
		}
	}

	async clearClipboard(
		run: CompanyMachineClipboardClear,
		signal: AbortSignal,
	): Promise<CompanyMachineClipboardCleared> {
		const pipe = this.#machinePipe(run.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_CODING_VALUE_UNAVAILABLE");
		if (
			![run.placementId, run.bootId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(run.desktopGeneration) ||
			run.desktopGeneration < 0
		)
			throw new Error("COMPANY_MACHINE_CODING_VALUE_INVALID");
		if (!this.#holdDesktop(run.placementId)) {
			if (!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal)))
				return { cleared: false };
			if (!(await this.#holdDesktopWithin(run.placementId, CODING_VALUE_WAIT_MS, signal)))
				throw new Error("COMPANY_MACHINE_CODING_VALUE_BUSY");
		}
		try {
			const outcome = await this.#clearAndRecord(pipe, run, signal, signal, "save");
			return outcome === "held" || outcome === "failed" ? { cleared: false } : outcome;
		} finally {
			this.#releaseDesktop(run.placementId, true);
		}
	}
	async #clearAndRecord(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: CompanyMachineClipboardClear,
		signal: AbortSignal,
		limit: AbortSignal,
		use: ClipboardClearUse,
	): Promise<CompanyMachineClipboardCleared | "held" | "failed"> {
		if (!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal))) return "held";
		const cleared = await this.#clearSelections(pipe, run, limit, use);
		if (cleared === "boot") return { refused: "MACHINE_BOOT_CHANGED" };
		if (cleared === "image") return { refused: "MACHINE_IMAGE_WITHOUT_CODING_VALUES" };
		if (cleared === "failed") return "failed";
		const answer = machineRecord(
			await this.#call(
				"qorpera_machine_desktop_clipboard_cleared",
				{ p_placement_id: run.placementId, p_generation: run.desktopGeneration },
				signal,
			),
			"COMPANY_MACHINE_CLIPBOARD_CLEARED_INVALID",
		);
		if (answer.schema !== "qorpera.machine-desktop-clipboard/v1")
			throw new Error("COMPANY_MACHINE_CLIPBOARD_CLEARED_INVALID");
		if (answer.state === "ok") return { cleared: true };
		if (answer.state === "refused" && answer.reason === "DESKTOP_MEMBER_IN_CONTROL") return "held";
		throw new Error("COMPANY_MACHINE_CLIPBOARD_CLEARED_INVALID");
	}
	async #clearSelections(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: Pick<CompanyMachineClipboardClear, "placementId" | "bootId">,
		limit: AbortSignal,
		use: ClipboardClearUse,
	): Promise<"cleared" | "boot" | "image" | "failed"> {
		try {
			const result = await withTimeoutScope(
				limit,
				this.#options.codingValueClearTimeoutMs ?? CODING_VALUE_CLEAR_MS,
				(checked) =>
					pipe(
						this.#policy.project,
						lxdCompanyMachineName(run.placementId),
						{
							command: ["/bin/sh", "-c", COMPANY_MACHINE_CLIPBOARD_CLEAR, run.bootId, use],
							environment: {},
							cwd: "/",
							maxStdoutBytes: 4096,
							stderrTailBytes: 0,
						},
						checked,
					),
			);
			if (result.exitCode === 0) return "cleared";
			if (result.exitCode === 97) return "boot";
			if (result.exitCode === 98) return "image";
		} catch {}
		console.error("COMPANY_MACHINE_CLIPBOARD_CLEAR_FAILED");
		return "failed";
	}
	async #clearOwed(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: CompanyMachineScreen,
		holding: boolean,
		signal: AbortSignal,
	): Promise<"held" | "owed" | "cleared"> {
		const took = !holding && this.#holdDesktop(run.placementId);
		if (!holding && !took) return "owed";
		try {
			return await withTimeoutScope(signal, this.#options.screenClearTimeoutMs ?? SCREEN_CLEAR_MS, async (limit) => {
				const outcome = await this.#clearAndRecord(
					pipe,
					{ placementId: run.placementId, bootId: run.bootId, desktopGeneration: run.desktopGeneration },
					limit,
					limit,
					"screen",
				);
				if (outcome === "held") return "held";
				return typeof outcome === "object" && "cleared" in outcome && outcome.cleared ? "cleared" : "owed";
			});
		} catch {
			signal.throwIfAborted();
			console.error("COMPANY_MACHINE_CLIPBOARD_CLEAR_FAILED");
			return "owed";
		} finally {
			if (took) this.#releaseDesktop(run.placementId, true);
		}
	}

	async screen(run: CompanyMachineScreen, signal: AbortSignal): Promise<CompanyMachineScreenOutcome> {
		const pipe = this.#machinePipe(run.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_SCREEN_UNAVAILABLE");
		if (
			![run.placementId, run.bootId, run.runId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(run.desktopGeneration) ||
			run.desktopGeneration < 0
		)
			throw new Error("COMPANY_MACHINE_SCREEN_INVALID");
		this.#seeGeneration(run.placementId, run.desktopGeneration);
		const acting = run.request.action !== null && run.request.action !== undefined;
		if (acting && !this.#holdDesktop(run.placementId)) return { refused: "DESKTOP_BUSY" };
		if (acting) this.#moveFence(run.placementId);
		let ended = false;
		let result: Awaited<ReturnType<typeof pipe>>;
		try {
			try {
				await this.#confirmFence(pipe, run.placementId, run.bootId, signal);
			} catch (error) {
				ended = true;
				throw error;
			}
			if (run.clearClipboard === true && (await this.#clearOwed(pipe, run, acting, signal)) === "held" && acting) {
				ended = true;
				return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			}
			result = await this.#screenHelper(pipe, run.placementId, run.bootId, run.request, signal);
			ended = result.exitCode === 0 || SCREEN_EXITS[result.exitCode] !== undefined;
		} finally {
			if (acting) this.#releaseDesktop(run.placementId, ended);
		}
		const exit = SCREEN_EXITS[result.exitCode];
		if (exit !== undefined) return { refused: exit };
		if (result.exitCode !== 0) throw new Error("COMPANY_MACHINE_SCREEN_FAILED");
		const shot = screenOutput(result.stdout);
		if ("refused" in shot) return shot;
		if (!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal)))
			return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
		const folder = this.#options.folder;
		if (!folder) return shot;
		const at: FolderRelease = { placementId: run.placementId, bootId: run.bootId, runId: run.runId };
		const f = this.#placements.get(run.placementId)?.folder;
		const boot = f?.bootId === run.bootId ? f : undefined;
		const heldBack =
			this.#heldAlready(at, boot) ?? (await this.#release(folder, at, boot, SCREEN_BOUNDARY_MS, signal));
		if (heldBack === undefined) return shot;
		const done = shot.header.action as { type?: unknown; exitCode?: unknown } | null;
		return Object.freeze({
			header: Object.freeze({
				...shot.header,
				action: done ? Object.freeze({ type: done.type, exitCode: done.exitCode }) : null,
				activeWindow: null,
				windows: Object.freeze([]),
				moreWindows: 0,
				png: 0,
			}),
			png: null,
			heldBack,
		});
	}
	async #screenHelper(
		pipe: MachinePipe,
		placementId: string,
		bootId: string,
		request: Record<string, unknown>,
		signal: AbortSignal,
	): ReturnType<NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>> {
		if (pipe.slept()) return bootChanged();
		const timeoutMs = this.#options.screenTimeoutMs ?? SCREEN_MS;
		const instanceName = lxdCompanyMachineName(placementId);
		if (this.#screenDaemon.supported && this.#daemon.hasScreenDaemon(this.#policy.project, instanceName)) {
			try {
				const reply = await withTimeoutScope(signal, timeoutMs, (checked) =>
					this.#screenDaemon.request(
						this.#policy.project,
						instanceName,
						{ op: "screen", expectedBootId: bootId, stdin: JSON.stringify(request) },
						checked,
						timeoutMs,
					),
				);
				if (isRecord(reply)) {
					if (reply.kind === "taken")
						return { exitCode: 96, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
					if (reply.kind === "refused" && typeof reply.code === "string") {
						return {
							exitCode: 0,
							stdout: Buffer.from(
								`${JSON.stringify({ schema: SCREEN_REFUSAL_SCHEMA, code: reply.code })}\n`,
								"utf8",
							),
							stderrTail: Buffer.alloc(0),
						};
					}
					if (reply.kind === "screen" && isRecord(reply.header)) {
						const headerLine = Buffer.from(`${JSON.stringify(reply.header)}\n`, "utf8");
						const png = typeof reply.pngBase64 === "string" ? Buffer.from(reply.pngBase64, "base64") : null;
						return {
							exitCode: 0,
							stdout: png ? Buffer.concat([headerLine, png]) : headerLine,
							stderrTail: Buffer.alloc(0),
						};
					}
				}
				this.#screenDaemon.evict(this.#policy.project, instanceName);
			} catch (error) {
				if (signal.aborted) throw error;
				if (error instanceof MachineGuestDaemonRefusal) {
					if (error.code === "MACHINE_GUEST_BOOT_CHANGED") {
						this.#screenDaemon.evict(this.#policy.project, instanceName);
						return { exitCode: 97, stdout: Buffer.alloc(0), stderrTail: Buffer.alloc(0) };
					}
					return {
						exitCode: 0,
						stdout: Buffer.from(
							`${JSON.stringify({ schema: SCREEN_REFUSAL_SCHEMA, code: error.code })}\n`,
							"utf8",
						),
						stderrTail: Buffer.alloc(0),
					};
				}
				this.#screenDaemon.evict(this.#policy.project, instanceName);
			}
		}
		return withTimeoutScope(signal, timeoutMs, (checked) =>
			pipe(
				this.#policy.project,
				instanceName,
				{
					command: ["/bin/sh", "-c", CODING_VALUE_ON_BOOT, bootId, "/usr/bin/node", COMPANY_MACHINE_SCREEN_HELPER],
					environment: {},
					cwd: "/",
					stdin: Buffer.from(JSON.stringify(request), "utf8"),
					maxStdoutBytes: SCREEN_OUTPUT_BYTES,
					stderrTailBytes: 0,
				},
				checked,
			),
		);
	}
	#holdDesktop(placementId: string): boolean {
		const now = this.#options.now ?? Date.now;
		const state = this.#placements.ensure(placementId);
		const busy = state.screenBusy;
		if (busy === "acting" || (typeof busy === "number" && busy > now())) return false;
		state.screenBusy = "acting";
		return true;
	}
	async #holdDesktopWithin(placementId: string, ms: number, signal: AbortSignal): Promise<boolean> {
		const now = this.#options.now ?? Date.now;
		const until = now() + ms;
		for (;;) {
			if (this.#holdDesktop(placementId)) return true;
			if (now() >= until) return false;
			await setTimeout(100, undefined, { signal });
		}
	}
	#releaseDesktop(placementId: string, ended: boolean): void {
		const now = this.#options.now ?? Date.now;
		const state = this.#placements.get(placementId);
		if (!state) return;
		if (ended) state.screenBusy = undefined;
		else state.screenBusy = now() + SCREEN_ACTION_GRACE_MS;
	}
	async #pictureAllowed(
		placementId: string,
		generation: number,
		userId: string | null,
		signal: AbortSignal,
	): Promise<boolean> {
		const answer = machineRecord(
			await this.#call(
				"qorpera_machine_desktop_picture_check",
				{ p_placement_id: placementId, p_generation: generation, p_user_id: userId },
				signal,
			),
			"COMPANY_MACHINE_PICTURE_CHECK_INVALID",
		);
		if (answer.schema !== "qorpera.machine-desktop-picture/v1")
			throw new Error("COMPANY_MACHINE_PICTURE_CHECK_INVALID");
		if (answer.state === "ok") return true;
		if (answer.state === "refused" && answer.reason === "DESKTOP_MEMBER_IN_CONTROL") return false;
		throw new Error("COMPANY_MACHINE_PICTURE_CHECK_INVALID");
	}

	async memberStart(start: CompanyMachineMemberStart, signal: AbortSignal): Promise<CompanyMachineMemberStartOutcome> {
		const pipe = this.#machinePipe(start.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_MEMBER_START_UNAVAILABLE");
		if (
			![start.placementId, start.bootId, start.startId].every((id) => UUID_PATTERN.test(id)) ||
			(start.open !== undefined && !memberOpenPathValid(start.open))
		)
			throw new Error("COMPANY_MACHINE_MEMBER_START_INVALID");
		let exitCode: number;
		try {
			exitCode = (
				await withTimeoutScope(signal, this.#options.memberStartTimeoutMs ?? MEMBER_START_MS, (checked) =>
					pipe(
						this.#policy.project,
						lxdCompanyMachineName(start.placementId),
						{
							command: companyMachineMemberStartCommand(start.bootId),
							environment: {},
							cwd: "/",
							maxStdoutBytes: 4096,
							stderrTailBytes: 0,
						},
						checked,
					),
				)
			).exitCode;
		} catch {
			signal.throwIfAborted();
			return { refused: "DESKTOP_DID_NOT_START" };
		}
		const started = MEMBER_START_EXITS[exitCode] ?? { refused: "DESKTOP_DID_NOT_START" };
		if (start.open === undefined || "refused" in started) return started;
		if (!(await this.#holdDesktopWithin(start.placementId, MEMBER_OPEN_WAIT_MS, signal)))
			return { refused: "DESKTOP_BUSY" };
		this.#moveFence(start.placementId);
		let checked: string;
		try {
			checked = await this.#openAllowed(start, signal);
			if (checked === "ok") await this.#confirmFence(pipe, start.placementId, start.bootId, signal);
		} catch (error) {
			this.#releaseDesktop(start.placementId, true);
			throw error;
		}
		if (checked !== "ok") {
			this.#releaseDesktop(start.placementId, true);
			return { refused: checked };
		}
		const openPath = start.open;
		let ended = false;
		try {
			exitCode = (
				await withTimeoutScope(signal, this.#options.memberOpenTimeoutMs ?? MEMBER_OPEN_MS, (checked) =>
					pipe(
						this.#policy.project,
						lxdCompanyMachineName(start.placementId),
						{
							command: companyMachineMemberOpenCommand(start.bootId),
							environment: {},
							cwd: "/",
							stdin: Buffer.from(openPath, "utf8"),
							maxStdoutBytes: 4096,
							stderrTailBytes: 0,
						},
						checked,
					),
				)
			).exitCode;
			ended = exitCode < 128;
		} catch {
			signal.throwIfAborted();
			return { refused: "DESKTOP_DID_NOT_OPEN" };
		} finally {
			const now = this.#options.now ?? Date.now;
			const state = this.#placements.get(start.placementId);
			if (state) state.screenBusy = now() + (ended ? MEMBER_OPEN_SETTLE_MS : SCREEN_ACTION_GRACE_MS);
		}
		return MEMBER_OPEN_EXITS[exitCode] ?? { refused: "DESKTOP_DID_NOT_OPEN" };
	}

	async #openAllowed(start: CompanyMachineMemberStart, signal: AbortSignal): Promise<string> {
		const answer = machineRecord(
			await this.#call(
				"qorpera_member_machine_desktop_open_check",
				{ p_start_id: start.startId, p_placement_id: start.placementId, p_boot_id: start.bootId },
				signal,
			),
			"COMPANY_MACHINE_OPEN_CHECK_INVALID",
		);
		if (answer.schema !== "qorpera.member-machine-desktop-open-check/v1")
			throw new Error("COMPANY_MACHINE_OPEN_CHECK_INVALID");
		if (answer.state === "ok" && Object.keys(answer).length === 2) return "ok";
		if (
			answer.state === "refused" &&
			typeof answer.reason === "string" &&
			[
				"DESKTOP_MEMBER_IN_CONTROL",
				"DESKTOP_OPEN_NOT_FOUND",
				"MACHINE_NOT_RUNNING",
				"MACHINE_BOOT_CHANGED",
			].includes(answer.reason)
		)
			return answer.reason;
		throw new Error("COMPANY_MACHINE_OPEN_CHECK_INVALID");
	}

	async memberAct(act: CompanyMachineMemberAct, signal: AbortSignal): Promise<CompanyMachineMemberActOutcome> {
		const pipe = this.#machinePipe(act.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_MEMBER_ACT_UNAVAILABLE");
		const verb = act.action?.type;
		const text = act.action?.text;
		const shared = act.shared === true;
		if (
			![act.placementId, act.bootId, act.actionId, act.userId].every((id) => UUID_PATTERN.test(id)) ||
			(act.shared !== undefined && typeof act.shared !== "boolean") ||
			!Number.isSafeInteger(act.seat) ||
			act.seat < (shared ? 0 : 1) ||
			typeof verb !== "string" ||
			!SCREEN_VERBS.includes(verb) ||
			verb === "open" ||
			(verb === "type") !== (typeof text === "string") ||
			(typeof text === "string" && (text.length === 0 || [...text].length > 500))
		)
			throw new Error("COMPANY_MACHINE_MEMBER_ACT_INVALID");
		this.#seeGeneration(act.placementId, act.seat);
		const pasted = typeof text === "string" && PASTED.test(text);
		if (!this.#holdDesktop(act.placementId)) return { refused: "DESKTOP_BUSY" };
		this.#moveFence(act.placementId);
		let seated: boolean;
		try {
			seated = await this.#pictureAllowed(act.placementId, act.seat, shared ? null : act.userId, signal);
		} catch (error) {
			this.#releaseDesktop(act.placementId, true);
			throw error;
		}
		if (!seated) {
			this.#releaseDesktop(act.placementId, true);
			return { refused: shared ? "DESKTOP_MEMBER_IN_CONTROL" : "DESKTOP_CONTROL_ENDED" };
		}
		try {
			await this.#confirmFence(pipe, act.placementId, act.bootId, signal);
		} catch (error) {
			this.#releaseDesktop(act.placementId, true);
			throw error;
		}
		let ended = false;
		try {
			if (typeof text === "string") {
				const began = Date.now();
				const typed = await withTimeoutScope(
					signal,
					this.#options.memberTypeTimeoutMs ?? MEMBER_TYPE_MS,
					(checked) =>
						pipe(
							this.#policy.project,
							lxdCompanyMachineName(act.placementId),
							{
								command: companyMachineMemberTypeCommand(act.bootId, pasted ? "paste" : "type"),
								environment: {},
								cwd: "/",
								stdin: Buffer.from(text, "utf8"),
								maxStdoutBytes: 4096,
								stderrTailBytes: 0,
							},
							checked,
						),
				);
				ended = typed.exitCode < 128;
				const refused = MEMBER_TYPE_EXITS[typed.exitCode];
				if (refused !== undefined) return { refused };
				if (typed.exitCode === 0) return { done: { exitCode: 0 } };
				const atLimit = Date.now() - began >= MEMBER_TYPE_UNIT_SECONDS * 1000;
				return { done: { exitCode: typed.exitCode === 1 && !atLimit ? 1 : null } };
			}
			const result = await this.#screenHelper(
				pipe,
				act.placementId,
				act.bootId,
				{
					schema: "qorpera.machine-screen-request/v1",
					receiptId: act.actionId,
					action: act.action,
					settleMs: 0,
					look: false,
				},
				signal,
			);
			ended = result.exitCode === 0 || SCREEN_EXITS[result.exitCode] !== undefined;
			const exit = SCREEN_EXITS[result.exitCode];
			if (exit !== undefined) return { refused: exit };
			if (result.exitCode !== 0) throw new Error("COMPANY_MACHINE_MEMBER_ACT_FAILED");
			const shot = screenOutput(result.stdout);
			if ("refused" in shot) return { refused: shot.refused };
			const done = shot.header.action as { type?: unknown; exitCode?: unknown } | null;
			if (!done || done.type !== verb) throw new Error("COMPANY_MACHINE_MEMBER_ACT_INVALID");
			return { done: { exitCode: done.exitCode as number | null } };
		} finally {
			try {
				if (pasted) await this.#clearCodingValue(pipe, act, "COMPANY_MACHINE_MEMBER_TEXT_CLEAR_FAILED");
			} finally {
				this.#releaseDesktop(act.placementId, ended);
			}
		}
	}

	async memberStream(
		stream: CompanyMachineMemberStream,
		sink: DesktopStreamSink,
		signal: AbortSignal,
	): Promise<string> {
		const pipe = this.#machinePipe(stream.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_MEMBER_STREAM_UNAVAILABLE");
		if (
			![stream.placementId, stream.bootId, stream.userId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(stream.generation) ||
			stream.generation < 0 ||
			!(stream.epoch === null || (Number.isSafeInteger(stream.epoch) && stream.epoch >= 0))
		)
			throw new Error("COMPANY_MACHINE_MEMBER_STREAM_INVALID");
		this.#seeGeneration(stream.placementId, stream.generation);
		const desktops = this.#options.desktopStreams;
		if (!desktops) return "STREAM_UNAVAILABLE";
		const now = () => performance.now();
		const releaseState = {
			cycles: 0,
			verifiedAt: Number.NEGATIVE_INFINITY,
			generation: -1,
			hasFolder: false,
		};
		let kept = this.#placements.get(stream.placementId)?.stream;
		while (!kept || kept.bootId !== stream.bootId || kept.stream.ended) {
			const placementId = stream.placementId;
			const bootId = stream.bootId;
			const live = this.#placements.evictIdleStreams(placementId, MAX_WATCHED_DESKTOPS);
			if (live >= MAX_WATCHED_DESKTOPS) return "STREAM_BUSY";
			const at = Math.max(this.#placements.get(placementId)?.streamStart ?? 0, this.#nodeStreamStart);
			if (at > now()) {
				await waitOrAbort(at - now(), signal);
				if (signal.aborted) return "closed";
				kept = this.#placements.get(placementId)?.stream;
				continue;
			}
			this.#placements.pruneExpiredStreamStarts(now());
			const state = this.#placements.ensure(placementId);
			state.streamStart = now() + (this.#options.desktopStartGapMs ?? DESKTOP_START_GAP_MS);
			this.#nodeStreamStart = now() + (this.#options.nodeStartGapMs ?? NODE_START_GAP_MS);
			const existing = state.stream;
			const currentBoot = this.#placements.currentBoot(placementId);
			const runUncachedStale =
				existing !== undefined &&
				!existing.stream.ended &&
				currentBoot !== undefined &&
				existing.bootId === currentBoot &&
				bootId !== currentBoot;
			if (runUncachedStale) {
				// WHY: A stale-boot reconnect must not displace or close the live relay for the current boot.
				const desktop: WatchedDesktop = desktops(
					{
						project: this.#policy.project,
						name: lxdCompanyMachineName(placementId),
						command: [
							"/bin/sh",
							"-c",
							COMPANY_MACHINE_DESKTOP_VIEW,
							bootId,
							COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM,
						],
						maxStdoutBytes: MEMBER_STREAM_MESSAGE_BYTES,
					},
					() => {},
				);
				try {
					return await desktop.watch(
						(cycleSignal) => this.#streamCycle(pipe, stream, releaseState, cycleSignal),
						sink,
						signal,
					);
				} finally {
					desktop.close?.();
				}
			}
			if (existing && !existing.stream.ended) {
				state.stream = undefined;
				existing.stream.close?.();
			}
			const desktop: WatchedDesktop = desktops(
				{
					project: this.#policy.project,
					name: lxdCompanyMachineName(placementId),
					command: ["/bin/sh", "-c", COMPANY_MACHINE_DESKTOP_VIEW, bootId, COMPANY_MACHINE_DESKTOP_VIEW_PROGRAM],
					maxStdoutBytes: MEMBER_STREAM_MESSAGE_BYTES,
				},
				() => {
					const current = this.#placements.get(placementId);
					if (current?.stream?.stream === desktop) current.stream = undefined;
				},
			);
			const superseded = state.stream;
			if (superseded && superseded.stream !== desktop && !superseded.stream.ended) {
				superseded.stream.close?.();
			}
			kept = { bootId, stream: desktop };
			state.stream = kept;
		}
		return kept.stream.watch(
			(cycleSignal) => this.#streamCycle(pipe, stream, releaseState, cycleSignal),
			sink,
			signal,
		);
	}
	async #streamCycle(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		stream: CompanyMachineMemberStream,
		cache: { cycles: number; verifiedAt: number; generation: number; hasFolder: boolean },
		signal: AbortSignal,
	): ReturnType<DesktopStreamRelease> {
		await this.#confirmFence(pipe, stream.placementId, stream.bootId, signal);
		const folder = this.#options.folder;
		const f = this.#placements.get(stream.placementId)?.folder;
		const boot = f?.bootId === stream.bootId ? f : undefined;
		const hasFolder = folder !== undefined && boot?.state !== "none";
		const asked = async (): Promise<"ok" | { readonly end: string }> => {
			const currentGeneration = this.#placements.get(stream.placementId)?.generation ?? 0;
			const knownBoot = this.#placements.currentBoot(stream.placementId);
			const bootMatches = knownBoot === undefined || knownBoot === stream.bootId;
			const nowMs = (this.#options.now ?? Date.now)();
			const cacheMs = this.#options.streamReleaseCacheMs ?? STREAM_RELEASE_CACHE_MS;
			if (
				cache.cycles >= 2 &&
				cacheMs > 0 &&
				bootMatches &&
				nowMs - cache.verifiedAt < cacheMs &&
				cache.generation === currentGeneration &&
				cache.hasFolder === hasFolder
			)
				return "ok";
			try {
				const answer = machineRecord(
					await this.#call(
						"qorpera_member_machine_stream_release",
						{
							p_placement_id: stream.placementId,
							p_boot_id: stream.bootId,
							p_user_id: stream.userId,
							p_generation: stream.generation,
							p_epoch: stream.epoch,
						},
						signal,
					),
					"COMPANY_MACHINE_MEMBER_STREAM_INVALID",
				);
				if (answer.schema !== "qorpera.member-machine-stream-release/v1")
					throw new Error("COMPANY_MACHINE_MEMBER_STREAM_INVALID");
				if (answer.state === "ok") {
					cache.cycles++;
					cache.verifiedAt = nowMs;
					cache.generation = currentGeneration;
					cache.hasFolder = hasFolder;
					return "ok";
				}
				cache.verifiedAt = Number.NEGATIVE_INFINITY;
				if (answer.state === "refused" && typeof answer.reason === "string" && /^[A-Z_]{1,64}$/.test(answer.reason))
					return { end: answer.reason };
				throw new Error("COMPANY_MACHINE_MEMBER_STREAM_INVALID");
			} catch (error) {
				cache.verifiedAt = Number.NEGATIVE_INFINITY;
				if (error instanceof CodingControlRefused && error.detail === MEMBER_UNREADABLE)
					return { end: "MEMBER_CANNOT_READ" };
				throw error;
			}
		};
		if (!folder) return asked();
		const at: FolderRelease = { placementId: stream.placementId, bootId: stream.bootId };
		if (this.#heldAlready(at, boot) !== undefined) return { end: "DESKTOP_NOT_SHOWN" };
		let verdict: "ok" | { readonly end: string } = "ok";
		const held = await this.#release(folder, at, boot, SCREEN_BOUNDARY_MS, signal, async () => {
			verdict = await asked();
			return verdict === "ok" ? undefined : HELD.untaken;
		});
		if (verdict !== "ok") return verdict;
		if (held === undefined) return "ok";
		if (held === HELD.ended || held === HELD.unreadable) return { end: "DESKTOP_NOT_SHOWN" };
		return "pending";
	}

	memberPointer(move: CompanyMachineMemberPointer): CompanyMachineMemberPointerOutcome {
		const pipe = this.#machinePipe(move.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_MEMBER_POINTER_UNAVAILABLE");
		if (
			![move.placementId, move.bootId, move.userId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(move.generation) ||
			move.generation < 0 ||
			typeof move.private !== "boolean" ||
			![move.x, move.y].every((value) => Number.isInteger(value) && value >= 0) ||
			move.x > SCREEN_MAX_WIDTH - 1 ||
			move.y > SCREEN_MAX_HEIGHT - 1
		)
			throw new Error("COMPANY_MACHINE_MEMBER_POINTER_INVALID");
		const state = this.#placements.ensure(move.placementId);
		if (this.#seeGeneration(move.placementId, move.generation)) state.mover?.stop.abort();
		if ((state.generation ?? 0) > move.generation)
			return { refused: move.private ? "DESKTOP_CONTROL_ENDED" : "DESKTOP_HELD_SINCE" };
		const now = this.#options.now ?? Date.now;
		const failed = state.moverFailed;
		if (failed?.bootId === move.bootId && now() - failed.at < MEMBER_POINTER_FAILED_MS)
			return { refused: failed.refused };
		let users = state.pointerUsers;
		if (!users) {
			users = new Map();
			state.pointerUsers = users;
		}
		users.set(move.userId, now());
		if (this.#acting(move.placementId)) return { moved: false };
		let mover = state.mover;
		if (mover && (mover.bootId !== move.bootId || mover.stop.signal.aborted)) {
			mover.stop.abort();
			state.mover = undefined;
			mover = undefined;
		}
		mover ??= this.#startMover(pipe, move.placementId, move.bootId);
		mover.pending = { x: move.x, y: move.y, fence: this.#fence(move.placementId), generation: move.generation };
		mover.wake();
		return { moved: true };
	}
	#acting(placementId: string): boolean {
		const now = this.#options.now ?? Date.now;
		const busy = this.#placements.get(placementId)?.screenBusy;
		return busy === "acting" || (typeof busy === "number" && busy > now());
	}
	#seeGeneration(placementId: string, generation: number): boolean {
		const state = this.#placements.ensure(placementId);
		const seen = state.generation;
		if (seen !== undefined && generation <= seen) return false;
		state.generation = generation;
		if (seen === undefined) return false;
		this.#moveFence(placementId);
		return true;
	}
	#fence(placementId: string): string {
		const state = this.#placements.ensure(placementId);
		state.fenceNonce ??= randomBytes(8).toString("hex");
		return `${state.fenceNonce}:${state.fenceCount ?? 0}`;
	}
	#moveFence(placementId: string): void {
		const state = this.#placements.ensure(placementId);
		state.fenceCount = (state.fenceCount ?? 0) + 1;
	}
	async #confirmFence(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		placementId: string,
		bootId: string,
		signal: AbortSignal,
		fresh = false,
	): Promise<PointerFence | null> {
		const now = this.#options.now ?? Date.now;
		let wrote = false;
		for (let round = 0; ; round++) {
			const current = this.#placements.get(placementId);
			const ended = current?.moverEnded;
			if (
				!fresh &&
				current?.mover === undefined &&
				(ended === undefined || now() - ended > POINTER_FENCE_AFTER_MOVER_MS)
			)
				return null;
			const fence = this.#fence(placementId);
			const published = current?.fencePublished;
			if (published?.bootId === bootId && published.fence === fence && (!fresh || wrote)) return published;
			if (round >= POINTER_FENCE_ROUNDS) throw new Error("COMPANY_MACHINE_POINTER_FENCE_FAILED");
			const writing = current?.fenceWrite;
			if (writing) {
				await writing.catch(() => undefined);
				signal.throwIfAborted();
				continue;
			}
			const state = this.#placements.ensure(placementId);
			const write = this.#writeFence(pipe, placementId, bootId, fence, signal).then((held) => {
				const liveState = this.#placements.get(placementId);
				if (!liveState) return;
				liveState.fencePublished = held ?? undefined;
			});
			state.fenceWrite = write;
			try {
				await write;
			} finally {
				const liveState = this.#placements.get(placementId);
				if (liveState?.fenceWrite === write) liveState.fenceWrite = undefined;
			}
			wrote = true;
			if (!this.#placements.get(placementId)?.fencePublished) return null;
		}
	}
	async #writeFence(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		placementId: string,
		bootId: string,
		fence: string,
		signal: AbortSignal,
	): Promise<PointerFence | null> {
		const written = await withTimeoutScope(signal, POINTER_FENCE_MS, (checked) =>
			pipe(
				this.#policy.project,
				lxdCompanyMachineName(placementId),
				{
					command: ["/bin/sh", "-c", COMPANY_MACHINE_POINTER_FENCE, bootId, fence],
					environment: {},
					cwd: "/",
					maxStdoutBytes: 128,
					stderrTailBytes: 0,
				},
				checked,
			),
		);
		if (written.exitCode === 97) return null;
		const held = /^([0-9a-f]{16}:[0-9]{1,15}) ([0-9a-f]{32}|none)$/.exec(
			Buffer.from(written.stdout).toString("ascii"),
		);
		if (written.exitCode !== 0 || !held) throw new Error("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		return { bootId, fence: held[1] as string, incarnation: held[2] as string };
	}
	#movesPointer(placementId: string, userId: string): boolean {
		const now = this.#options.now ?? Date.now;
		const at = this.#placements.get(placementId)?.pointerUsers?.get(userId);
		return at !== undefined && now() - at < MEMBER_POINTER_PLAIN_MS;
	}
	#startMover(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		placementId: string,
		bootId: string,
	): PointerMover {
		const mover: PointerMover = { bootId, stop: new AbortController(), pending: null, wake: () => {} };
		this.#placements.ensure(placementId).mover = mover;
		const current = (next: NonNullable<PointerMover["pending"]>) =>
			!this.#acting(placementId) &&
			next.fence === this.#fence(placementId) &&
			next.generation >= (this.#placements.get(placementId)?.generation ?? 0);
		async function* positions(): AsyncGenerator<Uint8Array> {
			while (!mover.stop.signal.aborted) {
				const next = mover.pending;
				if (next) {
					mover.pending = null;
					if (current(next)) yield Buffer.from(`${next.x} ${next.y} ${next.fence}\n`, "ascii");
					continue;
				}
				const idle = await new Promise<boolean>((resolve) => {
					const stopped = () => {
						globalThis.clearTimeout(timer);
						resolve(true);
					};
					const timer = globalThis.setTimeout(() => {
						mover.stop.signal.removeEventListener("abort", stopped);
						resolve(true);
					}, MEMBER_POINTER_IDLE_MS);
					timer.unref?.();
					mover.stop.signal.addEventListener("abort", stopped, { once: true });
					mover.wake = () => {
						globalThis.clearTimeout(timer);
						mover.stop.signal.removeEventListener("abort", stopped);
						resolve(false);
					};
				});
				mover.wake = () => {};
				if (idle) return;
			}
		}
		const now = this.#options.now ?? Date.now;
		const fail = (refused: "DESKTOP_NOT_RUNNING" | "MACHINE_BOOT_CHANGED" | "MACHINE_IMAGE_WITHOUT_SCREEN") => {
			const state = this.#placements.get(placementId);
			if (state) state.moverFailed = { bootId, refused, at: now() };
		};
		void (async () => {
			const fence = await this.#confirmFence(pipe, placementId, bootId, mover.stop.signal, true);
			if (!fence) return fail("MACHINE_BOOT_CHANGED");
			if (fence.incarnation === "none") return fail("DESKTOP_NOT_RUNNING");
			mover.stop.signal.throwIfAborted();
			const result = await pipe(
				this.#policy.project,
				lxdCompanyMachineName(placementId),
				{
					command: [
						"/bin/sh",
						"-c",
						COMPANY_MACHINE_MEMBER_POINTER,
						bootId,
						COMPANY_MACHINE_MEMBER_POINTER_PROGRAM,
						fence.incarnation,
					],
					environment: {},
					cwd: "/",
					stdin: positions(),
					maxStdoutBytes: 64,
					stderrTailBytes: 0,
				},
				mover.stop.signal,
			);
			const refused = MEMBER_POINTER_EXITS[result.exitCode];
			if (refused) fail(refused);
			if (result.exitCode === 94 || result.exitCode === 96) {
				const state = this.#placements.get(placementId);
				if (state) state.fencePublished = undefined;
			}
		})()
			.catch(() => {
				if (!mover.stop.signal.aborted) fail("DESKTOP_NOT_RUNNING");
			})
			.finally(() => {
				mover.stop.abort();
				const state = this.#placements.get(placementId);
				if (state?.mover === mover) {
					state.mover = undefined;
					state.moverEnded = now();
				}
			});
		return mover;
	}

	async memberLook(look: CompanyMachineMemberLook, signal: AbortSignal): Promise<CompanyMachineMemberLookOutcome> {
		const pipe = this.#machinePipe(look.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_MEMBER_LOOK_UNAVAILABLE");
		if (
			![look.placementId, look.bootId, look.userId].every((id) => UUID_PATTERN.test(id)) ||
			typeof look.keepDesktop !== "boolean" ||
			!Number.isSafeInteger(look.desktopGeneration) ||
			look.desktopGeneration < 0
		)
			throw new Error("COMPANY_MACHINE_MEMBER_LOOK_INVALID");
		this.#seeGeneration(look.placementId, look.desktopGeneration);
		let result: Awaited<ReturnType<typeof pipe>> | undefined;
		for (let attempt = 0; attempt < 2; attempt++) {
			const fence = await this.#confirmFence(pipe, look.placementId, look.bootId, signal);
			result = await withTimeoutScope(signal, this.#options.memberLookTimeoutMs ?? MEMBER_LOOK_MS, (checked) =>
				pipe(
					this.#policy.project,
					lxdCompanyMachineName(look.placementId),
					{
						command: [
							"/bin/sh",
							"-c",
							COMPANY_MACHINE_MEMBER_LOOK,
							look.bootId,
							look.keepDesktop ? "keep" : "look",
							this.#movesPointer(look.placementId, look.userId) ? "plain" : "drawn",
							fence ? `${fence.fence} ${fence.incarnation}` : "-",
						],
						environment: {},
						cwd: "/",
						maxStdoutBytes: SCREEN_PNG_BYTES,
						stderrTailBytes: 0,
					},
					checked,
				),
			);
			if (result.exitCode !== 93) break;
			const state = this.#placements.get(look.placementId);
			if (state?.fencePublished === fence) state.fencePublished = undefined;
		}
		if (!result || result.exitCode === 93) throw new Error("COMPANY_MACHINE_POINTER_FENCE_FAILED");
		const refused = MEMBER_LOOK_EXITS[result.exitCode];
		if (refused !== undefined) return { refused };
		if (result.exitCode === 94) throw new Error("COMPANY_MACHINE_MEMBER_LOOK_TOO_LARGE");
		if (result.exitCode !== 0) throw new Error("COMPANY_MACHINE_MEMBER_LOOK_FAILED");
		const png = Buffer.from(result.stdout);
		if (!screenPicture(png)) throw new Error("COMPANY_MACHINE_MEMBER_LOOK_INVALID");
		if (!(await this.#pictureAllowed(look.placementId, look.desktopGeneration, look.userId, signal)))
			return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
		const folder = this.#options.folder;
		if (folder) {
			const at: FolderRelease = { placementId: look.placementId, bootId: look.bootId };
			const f = this.#placements.get(look.placementId)?.folder;
			const boot = f?.bootId === look.bootId ? f : undefined;
			const heldBack =
				this.#heldAlready(at, boot) ??
				(await this.#release(folder, at, boot, SCREEN_BOUNDARY_MS, signal, () => this.#memberReads(look, signal)));
			if (heldBack !== undefined) return { held: heldBack === MEMBER_HIDDEN ? "hidden" : "pending" };
		}
		return Object.freeze({ png, etag: createHash("sha256").update(png).digest("hex") });
	}

	async accountFill(
		run: CompanyMachineAccountFill,
		seal: CompanyMachineAccountFillSeal,
		signal: AbortSignal,
	): Promise<CompanyMachineAccountFillOutcome> {
		const pipe = this.#machinePipe(run.placementId);
		if (!pipe) throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_UNAVAILABLE");
		if (
			![run.placementId, run.bootId, run.receiptId].every((id) => UUID_PATTERN.test(id)) ||
			!Number.isSafeInteger(run.desktopGeneration) ||
			run.desktopGeneration < 0
		)
			throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
		const memberHolds = async () =>
			!(await this.#pictureAllowed(run.placementId, run.desktopGeneration, null, signal));
		if (!this.#holdDesktop(run.placementId)) {
			if (await memberHolds()) return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			if (!(await this.#holdDesktopWithin(run.placementId, CODING_VALUE_WAIT_MS, signal)))
				throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_BUSY");
		}
		let ended = true;
		try {
			if (await memberHolds()) return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			ended = false;
			const outcome = await this.#runAccountFill(pipe, run, seal, memberHolds, signal);
			ended = true;
			return outcome;
		} finally {
			this.#releaseDesktop(run.placementId, ended);
		}
	}
	async #runAccountFill(
		pipe: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		run: CompanyMachineAccountFill,
		seal: CompanyMachineAccountFillSeal,
		memberHolds: () => Promise<boolean>,
		signal: AbortSignal,
	): Promise<CompanyMachineAccountFillOutcome> {
		return withTimeoutScope(signal, this.#options.accountFillTimeoutMs ?? ACCOUNT_FILL_MS, async (deadline) => {
			let send: (line: Buffer | null) => void = () => undefined;
			const second = new Promise<Buffer | null>((resolve) => {
				send = resolve;
			});
			const sealStop = new AbortController();
			const onDeadlineAbort = () => {
				send(null);
				sealStop.abort(deadline.reason);
			};
			if (deadline.aborted) onDeadlineAbort();
			else deadline.addEventListener("abort", onDeadlineAbort, { once: true });
			const target = Buffer.from(
				`${JSON.stringify(run.target)}
`,
				"utf8",
			);
			async function* stdin(): AsyncGenerator<Uint8Array> {
				yield target;
				const line = await second;
				if (line) yield line;
			}
			let held = Buffer.alloc(0);
			let ready: string | undefined;
			let code: string | undefined;
			let vaultRefused: { code: string; message: string } | undefined;
			let sealFailure: unknown;
			let sealCancelled = false;
			let memberTookOver = false;
			let sealing: Promise<void> | undefined;
			let invalid = false;
			const line = (text: string) => {
				let output: Record<string, unknown>;
				try {
					output = machineRecord(JSON.parse(text), "COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
				} catch {
					invalid = true;
					throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
				}
				const keys = Object.keys(output).sort().join();
				if (
					ready === undefined &&
					code === undefined &&
					output.schema === "qorpera.machine-account-fill-ready/v1" &&
					keys === "publicKey,schema" &&
					typeof output.publicKey === "string" &&
					/^[A-Za-z0-9_-]{43}$/.test(output.publicKey)
				) {
					const publicKey = output.publicKey;
					ready = publicKey;
					const sealFailed = (error: unknown) => {
						if (sealCancelled && sealFailure === undefined) return;
						sealFailure = error ?? new Error("COMPANY_MACHINE_ACCOUNT_FILL_SEAL_FAILED");
						send(null);
					};
					sealing = seal(publicKey, sealStop.signal)
						.then(async (answer) => {
							if (!("box" in answer)) {
								vaultRefused = answer.refused;
								send(null);
							} else if (await memberHolds()) {
								memberTookOver = true;
								send(null);
							} else send(Buffer.from(`${JSON.stringify(answer.box)}\n`, "utf8"));
						})
						.catch(sealFailed);
					return;
				}
				if (
					code === undefined &&
					output.schema === "qorpera.machine-account-fill-result/v1" &&
					keys === "code,schema" &&
					typeof output.code === "string" &&
					/^[A-Z][A-Z0-9_]{2,60}$/.test(output.code)
				) {
					code = output.code;
					send(null);
					return;
				}
				invalid = true;
				throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
			};
			const onStdout = (chunk: Buffer) => {
				held = Buffer.concat([held, chunk]);
				for (let end = held.indexOf(10); end >= 0; end = held.indexOf(10)) {
					const text = held.subarray(0, end).toString("utf8");
					held = Buffer.from(held.subarray(end + 1));
					line(text);
				}
			};
			let exitCode: number | undefined;
			try {
				exitCode = (
					await pipe(
						this.#policy.project,
						lxdCompanyMachineName(run.placementId),
						{
							command: [
								"/bin/sh",
								"-c",
								CODING_VALUE_ON_BOOT,
								run.bootId,
								"/usr/bin/node",
								COMPANY_MACHINE_ACCOUNT_FILL_HELPER,
							],
							environment: {},
							cwd: "/",
							stdin: stdin(),
							maxStdoutBytes: ACCOUNT_FILL_OUTPUT_BYTES,
							stderrTailBytes: 0,
							onStdout,
						},
						deadline,
					)
				).exitCode;
			} catch (error) {
				if (code === undefined || invalid) throw error;
			} finally {
				send(null);
				if (!deadline.aborted) sealCancelled = true;
				sealStop.abort();
				deadline.removeEventListener("abort", onDeadlineAbort);
			}
			await sealing;
			if (invalid) throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
			if (exitCode === 97) return { refused: "MACHINE_BOOT_CHANGED" };
			if (exitCode === 98) return { refused: "MACHINE_IMAGE_WITHOUT_ACCOUNT_FILLS" };
			if (exitCode !== undefined && exitCode !== 0) throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_FAILED");
			if (vaultRefused) return { vaultRefused };
			if (sealFailure !== undefined) throw sealFailure;
			if (memberTookOver) return { refused: "DESKTOP_MEMBER_IN_CONTROL" };
			if (code === "FILLED") return { filled: true };
			if (code === undefined || code === "FILL_NO_BOX") throw new Error("COMPANY_MACHINE_ACCOUNT_FILL_INVALID");
			return { refused: code };
		});
	}

	async execServer(
		input: {
			readonly placementId: string;
			readonly sessionId: string;
			readonly bootId: string;
			readonly kind?: "exec" | "sftp";
		},
		signal: AbortSignal,
	): Promise<{ write(line: string): void; lines: AsyncIterable<string>; close(): Promise<void> }> {
		const kind = input.kind ?? "exec";
		if (
			!UUID_PATTERN.test(input.placementId) ||
			!UUID_PATTERN.test(input.sessionId) ||
			!UUID_PATTERN.test(input.bootId) ||
			(kind !== "exec" && kind !== "sftp")
		)
			throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
		const exec = this.#machinePipe(input.placementId);
		if (!exec) throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
		const answer = parseHomeFolderAnswer(
			await this.#call("qorpera_folder_home_session_window", { p_session_id: input.sessionId }, signal),
			input,
		);
		if (answer.state === "refused") throw new Error(answer.reason);
		if (answer.session.bootId !== input.bootId) throw new Error("HOME_SESSION_ENDED");
		if (kind === "sftp") {
			if (!(await this.#homeSftp(input.placementId, input.bootId, exec, signal)))
				throw new Error("HOME_SFTP_MISSING");
		} else if (
			(await this.#homeCodex(input.placementId, input.bootId, exec, signal)) !== CLOUD_MACHINE_HOME.codexSha256
		)
			throw new Error("HOME_CODEX_NOT_PINNED");
		const home = this.#options.folder ? await this.#homeFolder(answer.session, signal) : undefined;
		if (signal.aborted) {
			await home?.close();
			throw signal.reason;
		}
		const toMachine = new LinePipe();
		const fromMachine = new LinePipe();
		const run = new AbortController();
		const stop = (): void => run.abort();
		let gate: ReturnType<NonNullable<typeof home>["gate"]> | undefined;
		let execPipe: ReturnType<NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>>;
		try {
			signal.addEventListener("abort", stop, { once: true });
			gate = home?.gate(
				(chunk) => fromMachine.push(chunk),
				() => {
					run.abort();
					fromMachine.end();
				},
				kind === "sftp"
					? { spacingMs: HOME_SFTP_RELEASE_SPACING_MS, burst: 1 }
					: { spacingMs: HOME_RELEASE_SPACING_MS, burst: HOME_RELEASE_BURST },
			);
			execPipe = exec(
				this.#policy.project,
				lxdCompanyMachineName(input.placementId),
				{
					command: companyMachineHomeCommand(input.bootId, input.sessionId, randomBytes(8).toString("hex"), kind),
					environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
					cwd: "/",
					stdin: toMachine.read(),
					stdout: (chunk) => (gate ? gate.push(chunk) : fromMachine.push(chunk)),
					maxStdoutBytes: LINE_PIPE_BYTES,
					stderrTailBytes: 4096,
				},
				run.signal,
			);
		} catch (error) {
			signal.removeEventListener("abort", stop);
			gate?.close();
			fromMachine.end();
			toMachine.end();
			await home?.close();
			throw error;
		}
		const pipe = execPipe
			.catch(() => undefined)
			.then(async () => {
				signal.removeEventListener("abort", stop);
				await gate?.drained();
				fromMachine.end();
				toMachine.end();
				await home?.close();
			});
		const ended = (): void => {
			toMachine.end();
			gate?.close();
			run.abort();
		};
		return {
			write:
				kind === "sftp"
					? (line) => {
							const bytes = sftpBytes(line);
							if (bytes) toMachine.push(bytes);
							else ended();
						}
					: (line) => toMachine.push(Buffer.from(`${line}\n`, "utf8")),
			lines: kind === "sftp" ? sftpLines(fromMachine.read()) : fromMachine.lines(),
			close: async () => {
				ended();
				await pipe;
			},
		};
	}
	async #homeCodex(
		placementId: string,
		bootId: string,
		exec: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		signal: AbortSignal,
	): Promise<string> {
		signal.throwIfAborted();
		let entry = this.#placements.get(placementId)?.homeCodex;
		if (!entry || entry.bootId !== bootId) {
			const controller = new AbortController();
			const created = {
				bootId,
				sha: undefined as unknown as Promise<string>,
				waiters: 0,
				controller,
				settled: false,
			};
			created.sha = withTimeoutScope(controller.signal, HOME_CODEX_HASH_MS, async (checked) => {
				const result = await exec(
					this.#policy.project,
					lxdCompanyMachineName(placementId),
					{
						command: ["/bin/sh", "-c", HOME_CODEX_ON_BOOT, bootId, CLOUD_MACHINE_HOME.codex],
						environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
						cwd: "/",
						maxStdoutBytes: 1024,
						stderrTailBytes: 512,
					},
					checked,
				);
				if (result.exitCode === 97) throw new Error("HOME_SESSION_ENDED");
				if (result.exitCode === 98) return "missing";
				const read = /^([0-9a-f]{64}) /.exec(result.stdout.toString("utf8"));
				if (result.exitCode !== 0 || !read) throw new Error("HOME_CODEX_UNREADABLE");
				return read[1] as string;
			}).then(
				(value) => {
					created.settled = true;
					return value;
				},
				(error) => {
					created.settled = true;
					const state = this.#placements.get(placementId);
					if (state?.homeCodex === created) state.homeCodex = undefined;
					throw error;
				},
			);
			created.sha.catch(() => undefined);
			const currentBoot = this.#placements.currentBoot(placementId);
			if (entry && currentBoot !== undefined && entry.bootId === currentBoot && bootId !== currentBoot) {
				// WHY: A stale-boot request must not abort or overwrite the current boot's in-flight Codex hash.
				entry = created;
			} else {
				if (entry && !entry.settled && currentBoot !== undefined && bootId === currentBoot)
					entry.controller.abort();
				this.#placements.ensure(placementId).homeCodex = created;
				entry = created;
			}
		}
		if (entry.settled) return await entry.sha;
		entry.waiters += 1;
		let onAbort: (() => void) | undefined;
		try {
			return await Promise.race([
				entry.sha,
				new Promise<never>((_, reject) => {
					onAbort = () => reject(signal.reason);
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}),
			]);
		} finally {
			if (onAbort) signal.removeEventListener("abort", onAbort);
			entry.waiters -= 1;
			if (!entry.settled && entry.waiters === 0) {
				const state = this.#placements.get(placementId);
				if (state?.homeCodex === entry) state.homeCodex = undefined;
				entry.controller.abort(signal.reason);
			}
		}
	}
	async #homeSftp(
		placementId: string,
		bootId: string,
		exec: NonNullable<LxdInstanceExecPipeClient["execInstancePipe"]>,
		signal: AbortSignal,
	): Promise<boolean> {
		if (this.#placements.get(placementId)?.homeSftp === bootId) return true;
		const result = await withTimeoutScope(signal, HOME_CODEX_HASH_MS, (checked) =>
			exec(
				this.#policy.project,
				lxdCompanyMachineName(placementId),
				{
					command: ["/bin/sh", "-c", HOME_SFTP_ON_BOOT, bootId, CLOUD_MACHINE_HOME.sftpServer],
					environment: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" },
					cwd: "/",
					maxStdoutBytes: 1024,
					stderrTailBytes: 512,
				},
				checked,
			),
		);
		if (result.exitCode === 97) throw new Error("HOME_SESSION_ENDED");
		if (result.exitCode === 98) return false;
		if (result.exitCode !== 0) throw new Error("HOME_SFTP_UNREADABLE");
		this.#placements.ensure(placementId).homeSftp = bootId;
		return true;
	}
	async #homeFolder(
		session: HomeFolderSession,
		signal: AbortSignal,
	): Promise<{
		gate(
			pass: (chunk: Buffer) => void,
			fail: (why: string) => void,
			pace: { readonly spacingMs: number; readonly burst: number },
		): HomeOutputGate;
		close(): Promise<void>;
	}> {
		const folder = this.#options.folder as FolderControl;
		const boot = await this.#settled(session, signal);
		const at: FolderRelease = { placementId: session.placementId, bootId: session.bootId, runId: session.runId };
		let counted = false;
		const leave = (): boolean => {
			if (!counted) return false;
			counted = false;
			const left = (boot.homeChannels.get(session.sessionId) ?? 1) - 1;
			if (left > 0) boot.homeChannels.set(session.sessionId, left);
			else boot.homeChannels.delete(session.sessionId);
			return left === 0;
		};
		if (boot.state === "open") {
			const window: FolderCommandWindow = {
				commandId: session.sessionId,
				runId: session.runId,
				staffAgentId: session.staffAgentId,
				requestedByUserId: session.requestedByUserId,
			};
			boot.homeChannels.set(session.sessionId, (boot.homeChannels.get(session.sessionId) ?? 0) + 1);
			counted = true;
			try {
				await withTimeoutScope(signal, 5000, (checked) => folder.openWindow(session.placementId, window, checked));
			} catch (error) {
				if (leave()) {
					boot.homes.delete(session.sessionId);
					const answered = await withTimeoutScope(undefined, WINDOWS_MS, (checked) =>
						folder.closeWindow(session.placementId, session.sessionId, checked),
					).catch(() => undefined);
					noted(boot, answered);
				}
				throw error;
			}
			boot.homes.set(session.sessionId, window);
		}
		let closing: Promise<void> | undefined;
		const close = (): Promise<void> => {
			closing ??= (async () => {
				if (!leave() || !boot.homes.delete(session.sessionId)) return;
				const answered = await withTimeoutScope(undefined, WINDOWS_MS, (checked) =>
					folder.closeWindow(session.placementId, session.sessionId, checked),
				).catch(() => undefined);
				noted(boot, answered);
			})();
			return closing;
		};
		const transient = new Set<string>([HELD.unanswered, HELD.unreleased, HELD.untaken, HELD.paused]);
		const release = async (): Promise<string | undefined> => {
			for (let tries = 1; ; tries++) {
				const held = this.#heldAlready(at, boot) ?? (await this.#release(folder, at, boot, BOUNDARY_MS, signal));
				if (held === undefined || !transient.has(held) || tries >= HOME_RELEASE_TRIES || signal.aborted)
					return held;
				await setTimeout(250 * tries, undefined, { signal }).catch(() => undefined);
			}
		};
		const first = await release().catch(() => HELD.untaken);
		if (first !== undefined) {
			await close();
			throw new Error("HOME_FOLDER_HELD");
		}
		return {
			gate: (pass, fail, pace) =>
				new HomeOutputGate({
					release,
					pass,
					fail,
					spacingMs: pace.spacingMs,
					burst: pace.burst,
					limitBytes: HOME_OUTPUT_WAIT_BYTES,
				}),
			close,
		};
	}
	async command(
		authority: CompanyMachineCommandAuthority,
		request: CompanyMachineCommand,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt> {
		if (request.action !== "start" || !this.#options.folder) return this.#command(authority, request, signal);
		const key = `${authority.placementId}/${authority.commandId}`;
		this.#delivery(key, 1);
		try {
			return await this.#command(authority, request, signal);
		} finally {
			this.#delivery(key, -1);
		}
	}
	#delivery(key: string, by: 1 | -1): void {
		const left = (this.#delivering.get(key) ?? 0) + by;
		if (left > 0) this.#delivering.set(key, left);
		else this.#delivering.delete(key);
		for (const touched of this.#looks) touched.add(key);
	}
	async #command(
		authority: CompanyMachineCommandAuthority,
		request: CompanyMachineCommand,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt> {
		const machine = { machineId: authority.machineId, project: this.#policy.project };
		if (
			!UUID_PATTERN.test(machine.machineId) ||
			!UUID_PATTERN.test(authority.placementId) ||
			!SHA.test(authority.inputSha256)
		)
			throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
		const name = lxdCompanyMachineName(authority.placementId);
		const commandId = request.action === "read" ? request.read.commandId : request.commandId;
		if (commandId !== authority.commandId) throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
		const nonce = randomUUID();
		const folder = this.#options.folder;
		const slept = this.#sleptSince(authority.placementId);
		let args: string[];
		if (request.action === "start") {
			if (request.inputSha256 !== authority.inputSha256) throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
			const boot = folder ? await this.#settled(authority, signal) : undefined;
			const fenced = () => {
				if (slept()) throw new Error("MACHINE_GUEST_BOOT_CHANGED");
				if (
					boot &&
					(this.#placements.get(authority.placementId)?.folder !== boot ||
						this.#ended(authority.placementId, boot.bootId))
				)
					throw new Error("COMPANY_MACHINE_FOLDER_ENDED");
			};
			if (folder && boot?.state === "open") {
				const { runId, staffAgentId, requestedByUserId } = authority;
				if (
					typeof runId !== "string" ||
					typeof staffAgentId !== "string" ||
					typeof requestedByUserId !== "string" ||
					![runId, staffAgentId, requestedByUserId].every((id) => UUID_PATTERN.test(id))
				)
					throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
				const window = { commandId, runId, staffAgentId, requestedByUserId };
				await withTimeoutScope(signal, 5000, async (checked) => {
					const closing = this.#closing.get(`${authority.placementId}/${commandId}`);
					if (closing && !checked.aborted) await awaitRaceAbort(closing, checked);
					if (checked.aborted) throw new Error("FOLDER_CONTROL_UNANSWERED");
					fenced();
					await folder.openWindow(authority.placementId, window, checked);
				});
				boot.windows.set(commandId, window);
			}
			let startInboxPayload: string | undefined;
			const startPayload = () => {
				if (startInboxPayload === undefined) {
					startInboxPayload = JSON.stringify({
						schema: "qorpera.machine-command-request/v1",
						machineId: machine.machineId,
						commandId,
						inputSha256: request.inputSha256,
						command: request.command,
						timeoutMs: request.timeoutMs,
					});
				}
				return startInboxPayload;
			};
			const on = boot?.bootId;
			args = ["start", commandId];
			fenced();
			let value: Record<string, unknown> | undefined;
			if (this.#daemon.supported) {
				try {
					const daemonResult = await this.#daemon.request(
						machine.project,
						name,
						{
							op: "start",
							args: [commandId],
							stdin: startPayload(),
							waitMs: 1500,
							...(on ? { expectedBootId: on } : {}),
						},
						signal,
					);
					if (isRecord(daemonResult)) value = daemonResult;
				} catch (error) {
					if (signal.aborted) throw error;
					if (error instanceof MachineGuestDaemonRefusal) {
						if (error.code === "MACHINE_GUEST_BOOT_CHANGED") this.#daemon.evict(machine.project, name);
						throw new Error(error.code);
					}
					this.#daemon.evict(machine.project, name);
				}
			}
			if (!value) {
				fenced();
				await this.#options.client.pushInstanceFile(
					machine.project,
					name,
					`${PATHS.state}/inbox/${commandId}.json`,
					startPayload(),
					0o400,
					signal,
				);
				fenced();
				const helper = ["/usr/bin/node", PATHS.helper, nonce, ...args];
				await this.#options.client.execInstance(
					machine.project,
					name,
					on ? ["/bin/sh", "-c", ON_BOOT, on, ...helper] : helper,
					signal,
				);
				const file = await this.#options.client.readInstanceFile(
					machine.project,
					name,
					`${PATHS.runtime}/replies/${nonce}.json`,
					65536,
					signal,
				);
				value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.content)) as Record<
					string,
					unknown
				>;
			}
			return this.#interpretCommandValue(authority, request, machine, commandId, value, folder, signal);
		} else if (request.action === "cancel") args = ["cancel", commandId];
		else {
			const limit = String(
				Math.min(
					request.read.limit ?? 4096,
					this.#placements.get(authority.placementId)?.pageBytes ?? CLOUD_CODING_COMMAND_LEGACY_PAGE_BYTES,
				),
			);
			args = [
				"read",
				commandId,
				...(request.read.tail ? ["tail", limit] : [String(request.read.offset ?? 0), limit]),
			];
		}
		let value: Record<string, unknown> | undefined;
		if (this.#daemon.supported) {
			try {
				const op = request.action;
				const opArgs = args.slice(1);
				const daemonResult = await this.#daemon.request(machine.project, name, { op, args: opArgs }, signal);
				if (isRecord(daemonResult)) value = daemonResult;
			} catch (error) {
				if (signal.aborted) throw error;
				if (error instanceof MachineGuestDaemonRefusal) throw new Error(error.code);
				this.#daemon.evict(machine.project, name);
			}
		}
		if (!value) {
			const helper = ["/usr/bin/node", PATHS.helper, nonce, ...args];
			await this.#options.client.execInstance(machine.project, name, helper, signal);
			const file = await this.#options.client.readInstanceFile(
				machine.project,
				name,
				`${PATHS.runtime}/replies/${nonce}.json`,
				65536,
				signal,
			);
			value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.content)) as Record<string, unknown>;
		}
		return this.#interpretCommandValue(authority, request, machine, commandId, value, folder, signal);
	}
	async #interpretCommandValue(
		authority: CompanyMachineCommandAuthority,
		request: CompanyMachineCommand,
		machine: { readonly machineId: string; readonly project: string },
		commandId: string,
		value: Record<string, unknown>,
		folder: FolderControl | undefined,
		signal: AbortSignal,
	): Promise<CloudMachineCommandReceipt> {
		if (value?.schema === "qorpera.machine-guest-refusal/v1")
			throw new Error(
				typeof value.code === "string" && /^[A-Z][A-Z0-9_:]{2,120}$/.test(value.code)
					? value.code
					: "MACHINE_GUEST_REFUSED",
			);
		const receipt = parseCloudMachineCommandReceipt(value);
		if (
			receipt.machineId !== machine.machineId ||
			receipt.commandId !== commandId ||
			receipt.inputSha256 !== authority.inputSha256 ||
			receipt.companyFolder !== undefined
		)
			throw new Error("COMPANY_MACHINE_COMMAND_INVALID");
		if (!folder) return receipt;
		const f = this.#placements.get(authority.placementId)?.folder;
		const boot = f?.bootId === authority.bootId ? f : undefined;
		const at = (request.action === "read" && !request.read.tail && request.read.offset) || 0;
		const holding = (heldBack?: string) => this.#told(authority, boot, held(receipt, at), heldBack, false);
		const already = this.#heldAlready(authority, boot);
		if (already !== undefined) return holding(already);
		if (receipt.state === "running" && receipt.log.totalBytes === 0) return holding();
		const heldBack = await this.#release(folder, authority, boot, BOUNDARY_MS, signal);
		return heldBack === undefined ? this.#told(authority, boot, receipt, undefined, true) : holding(heldBack);
	}
	#heldAlready(at: FolderRelease, boot: BootFolder | undefined): string | undefined {
		if (at.bootId && this.#ended(at.placementId, at.bootId)) return HELD.ended;
		if (boot?.unreadable) return HELD.unreadable;
		return undefined;
	}
	async #release(
		folder: FolderControl,
		at: FolderRelease,
		boot: BootFolder | undefined,
		boundaryMs: number,
		signal: AbortSignal,
		takeIn: () => Promise<string | undefined> = () => this.#inherit(at, boot, signal),
	): Promise<string | undefined> {
		const ended = () => !!at.bootId && this.#ended(at.placementId, at.bootId);
		if (boot?.state !== "none") {
			const answer = await withTimeoutScope(signal, boundaryMs, (checked) =>
				folder.boundary(at.placementId, [], checked),
			).catch(() => undefined);
			noted(boot, answer);
			if (ended()) return HELD.ended;
			if (answer?.reads !== "released") return unreleased(answer);
		}
		const refused = await takeIn();
		if (ended()) return HELD.ended;
		return refused;
	}
	#endedWhy(authority: CompanyMachineCommandAuthority): string {
		const ending =
			typeof authority.bootId === "string"
				? this.#placements.getEnding(authority.placementId, authority.bootId)
				: undefined;
		return (ending && FOLDER_ENDED[ending.cause]) || FOLDER_ENDED.stale;
	}
	#told(
		authority: CompanyMachineCommandAuthority,
		boot: BootFolder | undefined,
		receipt: CloudMachineCommandReceipt,
		heldBack: string | undefined,
		released: boolean,
	): CloudMachineCommandReceipt {
		const ended = typeof authority.bootId === "string" && this.#ended(authority.placementId, authority.bootId);
		let why: string | undefined;
		if (ended) why = this.#endedWhy(authority);
		else if (boot?.reason === "refused" && boot.refusal !== undefined)
			why =
				boot.refusal === VIEW_NOT_CURRENT
					? `${FOLDER_VIEWLESS.refused} because the machine is stopping, moving or starting again`
					: `${FOLDER_VIEWLESS.refused}: ${boot.refusal}`;
		else if (boot?.reason) why = FOLDER_VIEWLESS[boot.reason];
		const lost =
			receipt.state === "lost" && isCloudMachineFolderLost(authority.folderLost)
				? CLOUD_MACHINE_FOLDER_LOST[authority.folderLost]
				: undefined;
		const report: CloudMachineCommandFolder = {
			company: why !== undefined ? "none" : boot?.held ? "mounted" : "pending",
			...(why !== undefined ? { why } : {}),
			...(heldBack !== undefined ? { heldBack } : {}),
			...(lost !== undefined ? { lost } : {}),
		};
		const notSaved = released && boot ? boot.notSaved.splice(0) : [];
		let more = 0;
		const still: CloudMachineFolderNotSaved[] = [];
		let moreStill = 0;
		if (released && boot) {
			more = boot.moreNotSaved;
			boot.moreNotSaved = 0;
			for (const view of boot.stillNotSaved.values()) {
				moreStill += view.more;
				for (const item of view.paths)
					if (still.length < CLOUD_MACHINE_FOLDER_LIMITS.notSaved) still.push(item);
					else moreStill++;
			}
		}
		const shown = () => ({
			...report,
			...(notSaved.length ? { notSaved } : {}),
			...(more ? { moreNotSaved: more } : {}),
			...(still.length ? { stillNotSaved: still } : {}),
			...(moreStill ? { moreStillNotSaved: moreStill } : {}),
		});
		while (still.length && cloudMachineFolderBytes(shown()) > CLOUD_MACHINE_FOLDER_LIMITS.bytes) {
			still.pop();
			moreStill++;
		}
		while (notSaved.length && cloudMachineFolderBytes(shown()) > CLOUD_MACHINE_FOLDER_LIMITS.bytes) {
			notSaved.pop();
			more++;
		}
		return Object.freeze({ ...receipt, companyFolder: parseCloudMachineCommandFolder(shown()) });
	}
	async #inherit(
		authority: FolderRelease,
		boot: BootFolder | undefined,
		signal: AbortSignal,
	): Promise<string | undefined> {
		const { placementId, bootId, runId } = authority;
		if (
			typeof bootId !== "string" ||
			typeof runId !== "string" ||
			!UUID_PATTERN.test(bootId) ||
			!UUID_PATTERN.test(runId)
		)
			return HELD.untaken;
		const inheritId = randomUUID();
		try {
			const taken = machineRecord(
				await this.#call(
					"qorpera_folder_test_machine_inherit_reads",
					{ p_placement_id: placementId, p_boot_id: bootId, p_run_id: runId, p_inherit_id: inheritId },
					signal,
				),
				"COMPANY_MACHINE_INHERIT_INVALID",
			);
			return taken.schema === "qorpera.folder-inherit/v1" && taken.inheritId === inheritId
				? undefined
				: HELD.untaken;
		} catch (error) {
			if (!(error instanceof CodingControlRefused)) return HELD.untaken;
			if (boot && error.detail === "qorpera.test-machine/unreadable") boot.unreadable = true;
			return HELD.refused;
		}
	}
	async #memberReads(look: CompanyMachineMemberLook, signal: AbortSignal): Promise<string | undefined> {
		try {
			const checked = machineRecord(
				await this.#call(
					"qorpera_folder_member_machine_reads",
					{ p_placement_id: look.placementId, p_boot_id: look.bootId, p_user_id: look.userId },
					signal,
				),
				"COMPANY_MACHINE_MEMBER_READS_INVALID",
			);
			return checked.schema === "qorpera.folder-member-reads/v1" ? undefined : HELD.untaken;
		} catch (error) {
			return error instanceof CodingControlRefused && error.detail === MEMBER_UNREADABLE
				? MEMBER_HIDDEN
				: HELD.untaken;
		}
	}
	async #checkAppFolder(authority: CompanyMachineAppAuthority, signal: AbortSignal): Promise<void> {
		const folder = this.#options.folder;
		if (!folder) return;
		const f = this.#placements.get(authority.placementId)?.folder;
		const boot = f?.bootId === authority.bootId ? f : undefined;
		const at: FolderRelease = {
			placementId: authority.placementId,
			bootId: authority.bootId ?? undefined,
			runId: authority.runId,
		};
		if (this.#heldAlready(at, boot) !== undefined) throw new Error("COMPANY_MACHINE_FOLDER_HELD");
		if ((await this.#release(folder, at, boot, BOUNDARY_MS, signal)) !== undefined)
			throw new Error("COMPANY_MACHINE_FOLDER_HELD");
	}

	appStart(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppStartRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppStartResult> {
		return this.#appSupervisor.appStart(authority, request, signal);
	}

	appStop(
		authority: CompanyMachineAppAuthority,
		slug: string,
		signal: AbortSignal,
	): Promise<CompanyMachineAppStopResult> {
		return this.#appSupervisor.appStop(authority, slug, signal);
	}

	appHealth(
		authority: CompanyMachineAppAuthority,
		slug: string,
		signal: AbortSignal,
	): Promise<CompanyMachineAppHealthResult> {
		return this.#appSupervisor.appHealth(authority, slug, signal);
	}

	appReload(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppReloadRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppReloadResult> {
		return this.#appSupervisor.appReload(authority, request, signal);
	}

	appLogs(
		authority: CompanyMachineAppAuthority,
		request: CompanyMachineAppLogsRequest,
		signal: AbortSignal,
	): Promise<CompanyMachineAppLogsResult> {
		return this.#appSupervisor.appLogs(authority, request, signal);
	}

	async #settled(
		authority: Pick<CompanyMachineCommandAuthority, "placementId" | "bootId">,
		signal: AbortSignal,
	): Promise<BootFolder> {
		const deadline = Date.now() + FOLDER_WAIT_MS;
		for (;;) {
			if (typeof authority.bootId === "string" && this.#ended(authority.placementId, authority.bootId))
				throw new Error("COMPANY_MACHINE_FOLDER_ENDED");
			const f = this.#placements.get(authority.placementId)?.folder;
			if (typeof authority.bootId === "string" && f?.bootId === authority.bootId && f.state !== "pending") return f;
			if (typeof authority.bootId !== "string" || Date.now() >= deadline)
				throw new Error("COMPANY_MACHINE_FOLDER_UNANSWERED");
			await setTimeout(25, undefined, { signal });
		}
	}
}
