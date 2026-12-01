#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define MAX_LOG_BYTES 67108864LL
#define REFUSED_EXIT_CODE 125
#define STATE_ROOT "/var/lib/qorpera-machine"
#define RUNTIME_ROOT "/run/qorpera-machine"
#define IDENTITY_PATH RUNTIME_ROOT "/machine.json"
#define LEASE_PATH RUNTIME_ROOT "/lease.json"
#define RELAYS_ENDED_PATH RUNTIME_ROOT "/relays-ended.log"
#define BOOT_ID_PATH "/proc/sys/kernel/random/boot_id"
#define UPTIME_PATH "/proc/uptime"
#define FLUSH_INTERVAL_NS 250000000LL

static char g_boot_id[64];
static char g_command_id[64];
static volatile sig_atomic_t g_said = 0;

static size_t append_str(char *dst, size_t off, size_t cap, const char *s) {
	while (*s != '\0' && off + 1 < cap) dst[off++] = *s++;
	return off;
}

static size_t append_ll(char *dst, size_t off, size_t cap, long long val) {
	char tmp[32];
	size_t n = 0;
	unsigned long long u = (val < 0) ? 0ULL : (unsigned long long)val;
	do {
		tmp[n++] = (char)('0' + (u % 10ULL));
		u /= 10ULL;
	} while (u > 0 && n < sizeof(tmp));
	while (n > 0 && off + 1 < cap) dst[off++] = tmp[--n];
	return off;
}

static void say_relay_usage(void) {
	if (g_said || g_boot_id[0] == '\0' || g_command_id[0] == '\0') return;
	g_said = 1;
	struct rusage ru;
	if (getrusage(RUSAGE_SELF, &ru) != 0) return;
	long long usec = (long long)ru.ru_utime.tv_sec * 1000000LL + ru.ru_utime.tv_usec +
		(long long)ru.ru_stime.tv_sec * 1000000LL + ru.ru_stime.tv_usec;
	if (usec < 0) usec = 0;
	char line[192];
	size_t len = 0;
	len = append_str(line, len, sizeof(line), g_boot_id);
	len = append_str(line, len, sizeof(line), " ");
	len = append_str(line, len, sizeof(line), g_command_id);
	len = append_str(line, len, sizeof(line), " ");
	len = append_ll(line, len, sizeof(line), usec);
	len = append_str(line, len, sizeof(line), "\n");
	int fd = open(RELAYS_ENDED_PATH, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (fd < 0) return;
	size_t off = 0;
	while (off < len) {
		ssize_t w = write(fd, line + off, len - off);
		if (w <= 0) break;
		off += (size_t)w;
	}
	close(fd);
}

static void on_sigterm(int sig) {
	(void)sig;
	say_relay_usage();
	signal(SIGTERM, SIG_DFL);
	raise(SIGTERM);
}

static bool is_uuid(const char *s) {
	if (!s) return false;
	for (int i = 0; i < 36; i++) {
		char c = s[i];
		if (c == '\0') return false;
		if (i == 8 || i == 13 || i == 18 || i == 23) {
			if (c != '-') return false;
		} else {
			if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
		}
	}
	return s[36] == '\0';
}

static char *read_file_bounded(const char *path, size_t max_bytes, size_t *out_len) {
	int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
	if (fd < 0) return NULL;
	struct stat st;
	if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
		close(fd);
		return NULL;
	}
	size_t cap = (st.st_size > 0 && (size_t)st.st_size <= max_bytes) ? (size_t)st.st_size + 1 : max_bytes + 1;
	if (cap > max_bytes + 1) cap = max_bytes + 1;
	char *buf = malloc(cap);
	if (!buf) {
		close(fd);
		return NULL;
	}
	size_t total = 0;
	for (;;) {
		if (total > max_bytes) {
			free(buf);
			close(fd);
			return NULL;
		}
		if (total == cap - 1) {
			size_t next = cap * 2;
			if (next > max_bytes + 2) next = max_bytes + 2;
			char *grown = realloc(buf, next);
			if (!grown) {
				free(buf);
				close(fd);
				return NULL;
			}
			buf = grown;
			cap = next;
		}
		ssize_t n = read(fd, buf + total, cap - 1 - total);
		if (n < 0) {
			if (errno == EINTR) continue;
			free(buf);
			close(fd);
			return NULL;
		}
		if (n == 0) break;
		total += (size_t)n;
	}
	close(fd);
	if (total > max_bytes) {
		free(buf);
		return NULL;
	}
	buf[total] = '\0';
	if (out_len) *out_len = total;
	return buf;
}

static bool write_all_fd(int fd, const char *data, size_t len) {
	size_t off = 0;
	while (off < len) {
		ssize_t w = write(fd, data + off, len - off);
		if (w < 0) {
			if (errno == EINTR) continue;
			return false;
		}
		if (w == 0) return false;
		off += (size_t)w;
	}
	return true;
}

static void skip_ws(const char **p) {
	while (**p == ' ' || **p == '\t' || **p == '\r' || **p == '\n') (*p)++;
}

static int hex_val(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return c - 'a' + 10;
	if (c >= 'A' && c <= 'F') return c - 'A' + 10;
	return -1;
}

static bool parse_hex4(const char *s, uint32_t *out) {
	uint32_t v = 0;
	for (int i = 0; i < 4; i++) {
		int h = hex_val(s[i]);
		if (h < 0) return false;
		v = (v << 4) | (uint32_t)h;
	}
	*out = v;
	return true;
}

static bool append_utf8(char **buf, size_t *len, size_t *cap, uint32_t cp) {
	if (*len + 5 > *cap) {
		size_t next = (*cap < 64) ? 64 : (*cap * 2);
		char *grown = realloc(*buf, next);
		if (!grown) return false;
		*buf = grown;
		*cap = next;
	}
	if (cp <= 0x7F) {
		(*buf)[(*len)++] = (char)cp;
	} else if (cp <= 0x7FF) {
		(*buf)[(*len)++] = (char)(0xC0 | (cp >> 6));
		(*buf)[(*len)++] = (char)(0x80 | (cp & 0x3F));
	} else if (cp <= 0xFFFF) {
		(*buf)[(*len)++] = (char)(0xE0 | (cp >> 12));
		(*buf)[(*len)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
		(*buf)[(*len)++] = (char)(0x80 | (cp & 0x3F));
	} else if (cp <= 0x10FFFF) {
		(*buf)[(*len)++] = (char)(0xF0 | (cp >> 18));
		(*buf)[(*len)++] = (char)(0x80 | ((cp >> 12) & 0x3F));
		(*buf)[(*len)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
		(*buf)[(*len)++] = (char)(0x80 | (cp & 0x3F));
	} else {
		return false;
	}
	(*buf)[*len] = '\0';
	return true;
}

static char *parse_json_string(const char **p) {
	skip_ws(p);
	if (**p != '"') return NULL;
	(*p)++;
	size_t cap = 64, len = 0;
	char *out = malloc(cap);
	if (!out) return NULL;
	out[0] = '\0';
	while (**p != '\0') {
		unsigned char c = (unsigned char)**p;
		(*p)++;
		if (c == '"') return out;
		if (c < 0x20) {
			free(out);
			return NULL;
		}
		if (c != '\\') {
			if (len + 2 > cap) {
				size_t next = cap * 2;
				char *grown = realloc(out, next);
				if (!grown) {
					free(out);
					return NULL;
				}
				out = grown;
				cap = next;
			}
			out[len++] = (char)c;
			out[len] = '\0';
			continue;
		}
		char esc = **p;
		if (esc == '\0') {
			free(out);
			return NULL;
		}
		(*p)++;
		uint32_t cp = 0;
		switch (esc) {
			case '"': cp = '"'; break;
			case '\\': cp = '\\'; break;
			case '/': cp = '/'; break;
			case 'b': cp = '\b'; break;
			case 'f': cp = '\f'; break;
			case 'n': cp = '\n'; break;
			case 'r': cp = '\r'; break;
			case 't': cp = '\t'; break;
			case 'u': {
				if (!parse_hex4(*p, &cp)) {
					free(out);
					return NULL;
				}
				*p += 4;
				if (cp >= 0xD800 && cp <= 0xDBFF) {
					if ((*p)[0] != '\\' || (*p)[1] != 'u') {
						free(out);
						return NULL;
					}
					uint32_t low = 0;
					if (!parse_hex4(*p + 2, &low) || low < 0xDC00 || low > 0xDFFF) {
						free(out);
						return NULL;
					}
					*p += 6;
					cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
				} else if (cp >= 0xDC00 && cp <= 0xDFFF) {
					free(out);
					return NULL;
				}
				break;
			}
			default:
				free(out);
				return NULL;
		}
		if (cp == 0) {
			free(out);
			return NULL;
		}
		if (!append_utf8(&out, &len, &cap, cp)) {
			free(out);
			return NULL;
		}
	}
	free(out);
	return NULL;
}

static bool skip_json_value(const char **p, int depth);

static bool skip_json_object(const char **p, int depth) {
	if (depth > 32 || **p != '{') return false;
	(*p)++;
	skip_ws(p);
	if (**p == '}') {
		(*p)++;
		return true;
	}
	for (;;) {
		char *key = parse_json_string(p);
		if (!key) return false;
		free(key);
		skip_ws(p);
		if (**p != ':') return false;
		(*p)++;
		if (!skip_json_value(p, depth + 1)) return false;
		skip_ws(p);
		if (**p == ',') {
			(*p)++;
			continue;
		}
		if (**p == '}') {
			(*p)++;
			return true;
		}
		return false;
	}
}

static bool skip_json_array(const char **p, int depth) {
	if (depth > 32 || **p != '[') return false;
	(*p)++;
	skip_ws(p);
	if (**p == ']') {
		(*p)++;
		return true;
	}
	for (;;) {
		if (!skip_json_value(p, depth + 1)) return false;
		skip_ws(p);
		if (**p == ',') {
			(*p)++;
			continue;
		}
		if (**p == ']') {
			(*p)++;
			return true;
		}
		return false;
	}
}

static bool skip_json_value(const char **p, int depth) {
	skip_ws(p);
	if (**p == '"') {
		char *s = parse_json_string(p);
		if (!s) return false;
		free(s);
		return true;
	}
	if (**p == '{') return skip_json_object(p, depth);
	if (**p == '[') return skip_json_array(p, depth);
	if (strncmp(*p, "true", 4) == 0) { *p += 4; return true; }
	if (strncmp(*p, "false", 5) == 0) { *p += 5; return true; }
	if (strncmp(*p, "null", 4) == 0) { *p += 4; return true; }
	if (**p == '-' || isdigit((unsigned char)**p)) {
		if (**p == '-') (*p)++;
		if (!isdigit((unsigned char)**p)) return false;
		while (isdigit((unsigned char)**p)) (*p)++;
		if (**p == '.') {
			(*p)++;
			if (!isdigit((unsigned char)**p)) return false;
			while (isdigit((unsigned char)**p)) (*p)++;
		}
		if (**p == 'e' || **p == 'E') {
			(*p)++;
			if (**p == '+' || **p == '-') (*p)++;
			if (!isdigit((unsigned char)**p)) return false;
			while (isdigit((unsigned char)**p)) (*p)++;
		}
		return true;
	}
	return false;
}

static const char *find_object_field(const char *obj_start, const char *target_key) {
	const char *p = obj_start;
	skip_ws(&p);
	if (*p != '{') return NULL;
	p++;
	skip_ws(&p);
	if (*p == '}') return NULL;
	for (;;) {
		char *key = parse_json_string(&p);
		if (!key) return NULL;
		skip_ws(&p);
		if (*p != ':') {
			free(key);
			return NULL;
		}
		p++;
		skip_ws(&p);
		bool match = (strcmp(key, target_key) == 0);
		free(key);
		if (match) return p;
		if (!skip_json_value(&p, 0)) return NULL;
		skip_ws(&p);
		if (*p == ',') {
			p++;
			continue;
		}
		return NULL;
	}
}

static char *json_get_string(const char *obj, const char *key) {
	const char *val = find_object_field(obj, key);
	if (!val) return NULL;
	return parse_json_string(&val);
}

static bool json_get_int64(const char *obj, const char *key, long long *out) {
	const char *val = find_object_field(obj, key);
	if (!val) return false;
	skip_ws(&val);
	if (!isdigit((unsigned char)*val) && *val != '-') return false;
	char *end = NULL;
	errno = 0;
	long long v = strtoll(val, &end, 10);
	if (errno != 0 || end == val || (*end == '.' || *end == 'e' || *end == 'E')) return false;
	*out = v;
	return true;
}

static bool read_uptime_ms(long long *out_ms) {
	size_t len = 0;
	char *raw = read_file_bounded(UPTIME_PATH, 256, &len);
	if (!raw) return false;
	char *end = NULL;
	errno = 0;
	double secs = strtod(raw, &end);
	free(raw);
	if (errno != 0 || end == raw || secs < 0.0) return false;
	*out_ms = (long long)(secs * 1000.0);
	return true;
}

static void write_refusal_log(const char *log_path, const char *code) {
	int fd = open(log_path, O_WRONLY | O_APPEND | O_NOFOLLOW | O_CLOEXEC);
	if (fd < 0) return;
	struct stat st;
	if (fstat(fd, &st) == 0 && st.st_size == 0) {
		char msg[160];
		int n = snprintf(msg, sizeof(msg), "%s\n", code);
		if (n > 0 && (size_t)n < sizeof(msg)) {
			(void)write_all_fd(fd, msg, (size_t)n);
			(void)fsync(fd);
		}
	}
	close(fd);
}

static int refuse_and_exit(const char *log_path, const char *code) {
	fprintf(stderr, "MACHINE_GUEST_COMMAND_REFUSED %s\n", code);
	if (log_path) write_refusal_log(log_path, code);
	say_relay_usage();
	return REFUSED_EXIT_CODE;
}

static bool cgroup_is_sole_process(void) {
	char *cg = read_file_bounded("/proc/self/cgroup", 4096, NULL);
	if (!cg) return false;
	const char *p = cg;
	const char *rel = NULL;
	while (*p != '\0') {
		if (strncmp(p, "0::", 3) == 0) {
			rel = p + 3;
			break;
		}
		const char *nl = strchr(p, '\n');
		if (!nl) break;
		p = nl + 1;
	}
	if (!rel || rel[0] != '/') {
		free(cg);
		return false;
	}
	size_t rlen = 0;
	while (rel[rlen] != '\0' && rel[rlen] != '\n' && rel[rlen] != '\r') rlen++;
	if (rlen == 0 || rlen > 512) {
		free(cg);
		return false;
	}
	char procs_path[640];
	int pn = snprintf(procs_path, sizeof(procs_path), "/sys/fs/cgroup%.*s/cgroup.procs", (int)rlen, rel);
	free(cg);
	if (pn <= 0 || (size_t)pn >= sizeof(procs_path)) return false;
	char *procs = read_file_bounded(procs_path, 4096, NULL);
	if (!procs) return false;
	long self_pid = (long)getpid();
	bool saw_self = false;
	bool sole = true;
	const char *cur = procs;
	while (*cur != '\0') {
		while (*cur == ' ' || *cur == '\t' || *cur == '\r' || *cur == '\n') cur++;
		if (*cur == '\0') break;
		char *end = NULL;
		errno = 0;
		long pid = strtol(cur, &end, 10);
		if (errno != 0 || end == cur || pid <= 0) {
			sole = false;
			break;
		}
		if (pid == self_pid) saw_self = true;
		else {
			sole = false;
			break;
		}
		cur = end;
	}
	free(procs);
	return sole && saw_self;
}

static void write_completion_atomic(const char *cmd_dir, const char *cancel_path, int exit_code) {
	if (strlen(cmd_dir) > 255) return;
	struct stat st;
	bool cancelled = (lstat(cancel_path, &st) == 0);
	const char *state = cancelled ? "cancelled" : (exit_code == 0 ? "succeeded" : "failed");
	char payload[256];
	int len;
	if (cancelled) {
		len = snprintf(payload, sizeof(payload),
			"{\"schema\":\"qorpera.machine-command-completion/v1\",\"state\":\"cancelled\",\"exitCode\":null}\n");
	} else {
		int reported = (exit_code == 0) ? 0 : ((exit_code >= 1 && exit_code <= 255) ? exit_code : 1);
		len = snprintf(payload, sizeof(payload),
			"{\"schema\":\"qorpera.machine-command-completion/v1\",\"state\":\"%s\",\"exitCode\":%d}\n",
			state, reported);
	}
	if (len <= 0 || (size_t)len >= sizeof(payload)) return;
	char tmp_path[512];
	char final_path[512];
	int tn = snprintf(tmp_path, sizeof(tmp_path), "%.255s/.completion-%ld.tmp", cmd_dir, (long)getpid());
	int fn = snprintf(final_path, sizeof(final_path), "%.255s/completion.json", cmd_dir);
	if (tn <= 0 || (size_t)tn >= sizeof(tmp_path) || fn <= 0 || (size_t)fn >= sizeof(final_path)) return;
	int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (fd < 0) return;
	bool ok = write_all_fd(fd, payload, (size_t)len) && fsync(fd) == 0;
	close(fd);
	if (!ok) {
		unlink(tmp_path);
		return;
	}
	if (link(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return;
	}
	unlink(tmp_path);
}

static long long mono_ns(void) {
	struct timespec ts;
	if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
	return (long long)ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

int main(int argc, char **argv) {
	if (geteuid() != 0) return refuse_and_exit(NULL, "MACHINE_GUEST_ROOT_REQUIRED");
	if (argc != 2 || !is_uuid(argv[1])) return refuse_and_exit(NULL, "INVALID_MACHINE_GUEST_ARGUMENTS");
	snprintf(g_command_id, sizeof(g_command_id), "%.36s", argv[1]);

	char cmd_dir[256];
	char intent_path[512];
	char log_path[512];
	char cancel_path[512];
	int dn = snprintf(cmd_dir, sizeof(cmd_dir), "%s/commands/%.36s", STATE_ROOT, g_command_id);
	if (dn <= 0 || (size_t)dn >= sizeof(cmd_dir)) return refuse_and_exit(NULL, "INVALID_MACHINE_GUEST_ARGUMENTS");
	snprintf(intent_path, sizeof(intent_path), "%s/intent.json", cmd_dir);
	snprintf(log_path, sizeof(log_path), "%s/output.log", cmd_dir);
	snprintf(cancel_path, sizeof(cancel_path), "%s/cancel.json", cmd_dir);

	size_t boot_len = 0;
	char *boot_raw = read_file_bounded(BOOT_ID_PATH, 128, &boot_len);
	if (!boot_raw) return refuse_and_exit(log_path, "MACHINE_GUEST_IDENTITY_INVALID");
	while (boot_len > 0 && (boot_raw[boot_len - 1] == '\n' || boot_raw[boot_len - 1] == '\r' || boot_raw[boot_len - 1] == ' ')) {
		boot_raw[--boot_len] = '\0';
	}
	if (!is_uuid(boot_raw)) {
		free(boot_raw);
		return refuse_and_exit(log_path, "MACHINE_GUEST_IDENTITY_INVALID");
	}
	snprintf(g_boot_id, sizeof(g_boot_id), "%.36s", boot_raw);
	free(boot_raw);

	char *id_json = read_file_bounded(IDENTITY_PATH, 4096, NULL);
	if (!id_json) return refuse_and_exit(log_path, "MACHINE_GUEST_IDENTITY_INVALID");
	char *id_schema = json_get_string(id_json, "schema");
	char *id_machine = json_get_string(id_json, "machineId");
	char *id_boot = json_get_string(id_json, "bootId");
	free(id_json);
	if (!id_schema || strcmp(id_schema, "qorpera.machine-guest/v1") != 0 ||
		!is_uuid(id_machine) || !id_boot || strcmp(id_boot, g_boot_id) != 0) {
		free(id_schema);
		free(id_machine);
		free(id_boot);
		return refuse_and_exit(log_path, "MACHINE_GUEST_IDENTITY_INVALID");
	}
	free(id_schema);
	free(id_boot);

	char *intent_json = read_file_bounded(intent_path, 131072, NULL);
	if (!intent_json) {
		free(id_machine);
		return refuse_and_exit(log_path, "MACHINE_GUEST_INTENT_INVALID");
	}
	char *in_schema = json_get_string(intent_json, "schema");
	char *in_boot = json_get_string(intent_json, "bootId");
	const char *req_obj = find_object_field(intent_json, "request");
	char *req_cmd_id = req_obj ? json_get_string(req_obj, "commandId") : NULL;
	char *req_machine = req_obj ? json_get_string(req_obj, "machineId") : NULL;
	char *command_str = req_obj ? json_get_string(req_obj, "command") : NULL;
	free(intent_json);
	bool intent_ok = in_schema && strcmp(in_schema, "qorpera.machine-command-intent/v1") == 0 &&
		in_boot && strcmp(in_boot, g_boot_id) == 0 &&
		req_cmd_id && strcmp(req_cmd_id, g_command_id) == 0 &&
		req_machine && strcmp(req_machine, id_machine) == 0 &&
		command_str && command_str[0] != '\0';
	free(in_schema);
	free(in_boot);
	free(req_cmd_id);
	free(req_machine);
	if (!intent_ok) {
		free(id_machine);
		free(command_str);
		return refuse_and_exit(log_path, "MACHINE_GUEST_INTENT_INVALID");
	}

	char *lease_json = read_file_bounded(LEASE_PATH, 4096, NULL);
	long long now_ms = 0, exp_ms = 0;
	bool lease_ok = false;
	if (lease_json && read_uptime_ms(&now_ms)) {
		char *l_schema = json_get_string(lease_json, "schema");
		char *l_machine = json_get_string(lease_json, "machineId");
		char *l_boot = json_get_string(lease_json, "bootId");
		lease_ok = l_schema && strcmp(l_schema, "qorpera.machine-guest-lease/v1") == 0 &&
			l_machine && strcmp(l_machine, id_machine) == 0 &&
			l_boot && strcmp(l_boot, g_boot_id) == 0 &&
			json_get_int64(lease_json, "expiresAtMonoMs", &exp_ms) &&
			now_ms < exp_ms;
		free(l_schema);
		free(l_machine);
		free(l_boot);
	}
	free(lease_json);
	free(id_machine);
	if (!lease_ok) {
		free(command_str);
		return refuse_and_exit(log_path, "MACHINE_GUEST_LEASE_UNAVAILABLE");
	}

	int log_fd = open(log_path, O_WRONLY | O_APPEND | O_NOFOLLOW | O_CLOEXEC);
	if (log_fd < 0) {
		free(command_str);
		say_relay_usage();
		return 1;
	}

	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_sigterm;
	sigaction(SIGTERM, &sa, NULL);

	int pfd[2];
	if (pipe2(pfd, O_CLOEXEC) != 0) {
		close(log_fd);
		free(command_str);
		say_relay_usage();
		return 1;
	}

	pid_t child = fork();
	if (child < 0) {
		close(pfd[0]);
		close(pfd[1]);
		close(log_fd);
		free(command_str);
		say_relay_usage();
		return 1;
	}
	if (child == 0) {
		signal(SIGTERM, SIG_DFL);
		int devnull = open("/dev/null", O_RDONLY);
		if (devnull >= 0) {
			dup2(devnull, STDIN_FILENO);
			if (devnull > STDERR_FILENO) close(devnull);
		}
		dup2(pfd[1], STDOUT_FILENO);
		dup2(pfd[1], STDERR_FILENO);
		close(pfd[0]);
		close(pfd[1]);
		if (chdir("/root") != 0) _exit(127);
		char *const child_argv[] = { "/bin/bash", "-l", "-c", command_str, NULL };
		char *const child_env[] = {
			"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			"HOME=/root",
			"USER=root",
			"LOGNAME=root",
			"SHELL=/bin/bash",
			"LANG=C.UTF-8",
			"DEBIAN_FRONTEND=noninteractive",
			NULL
		};
		execve("/bin/bash", child_argv, child_env);
		_exit(127);
	}

	close(pfd[1]);
	free(command_str);

	char io_buf[65536];
	long long accepted = 0;
	long long last_sync = mono_ns();
	bool dirty = false;
	for (;;) {
		ssize_t n = read(pfd[0], io_buf, sizeof(io_buf));
		if (n < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (n == 0) break;
		long long rem = (MAX_LOG_BYTES + 1) - accepted;
		if (rem > 0) {
			size_t take = (n < rem) ? (size_t)n : (size_t)rem;
			if (write_all_fd(log_fd, io_buf, take)) {
				accepted += (long long)take;
				dirty = true;
			}
			long long now = mono_ns();
			if (dirty && now - last_sync >= FLUSH_INTERVAL_NS) {
				(void)fdatasync(log_fd);
				dirty = false;
				last_sync = now;
			}
		}
	}
	close(pfd[0]);

	int status = 0;
	while (waitpid(child, &status, 0) < 0) {
		if (errno != EINTR) break;
	}
	int exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128;

	(void)fsync(log_fd);
	close(log_fd);
	if (cgroup_is_sole_process()) write_completion_atomic(cmd_dir, cancel_path, exit_code);
	say_relay_usage();
	return exit_code;
}
