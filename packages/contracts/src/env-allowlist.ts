export const RESERVED_ENV_BASE_PREFIXES: readonly string[] = /* @__PURE__ */ Object.freeze([
	"QORPERA_",
	"LD_",
	"DYLD_",
	"GIT_",
	"BASH_",
	"SSH_",
	"SUDO_",
	"XDG_",
	"DBUS_",
	"DOCKER_",
	"SYSTEMD_",
	"LC_",
	"CLAUDE_",
	"CODEX_",
]);

export const RESERVED_ENV_BASE_NAMES: ReadonlySet<string> = /* @__PURE__ */ new Set<string>([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"TMPDIR",
	"IFS",
	"ENV",
	"PROMPT_COMMAND",
	"CDPATH",
	"GLOBIGNORE",
	"SHELLOPTS",
	"BASHOPTS",
	"NODE_OPTIONS",
	"NODE_PATH",
	"PYTHONPATH",
	"PYTHONSTARTUP",
	"PERL5OPT",
	"RUBYOPT",
	"CLASSPATH",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"FTP_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"all_proxy",
	"ftp_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"NODE_TLS_REJECT_UNAUTHORIZED",
]);

export function isReservedBaseEnvName(name: string): boolean {
	if (RESERVED_ENV_BASE_NAMES.has(name)) return true;
	for (let i = 0; i < RESERVED_ENV_BASE_PREFIXES.length; i += 1) {
		if (name.startsWith(RESERVED_ENV_BASE_PREFIXES[i]!)) return true;
	}
	return false;
}
