#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define STATE_ROOT "/var/lib/qorpera-guest"
#define MAX_INPUT_BYTES 131072U
#define MAX_COMMAND_BYTES 16384U
#define MAX_CWD_BYTES 4096U
#define MAX_ENV_ENTRIES 256U
#define MAX_ENV_KEY_BYTES 128U
#define MAX_ENV_VAL_BYTES 32768U
#define MIN_SESSION_UID 200000LL
#define MAX_SESSION_UID 524287LL
#define MAX_SAFE_INT 9007199254740991LL
#define RING_SEGMENT_BYTES 1048576LL
#define RING_MAX_SEGMENTS 8
#define RELAY_REFUSED 125
#define STDIN_TIMEOUT_MS 15000

static volatile sig_atomic_t g_stopping = 0;

static void on_sigterm(int sig) {
	(void)sig;
	g_stopping = 1;
}

static bool is_hex32(const char *s) {
	if (!s) return false;
	for (int i = 0; i < 32; i++) {
		char c = s[i];
		if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
	}
	return s[32] == '\0';
}

static bool uuid_to_compact(const char *uuid, char out[33]) {
	if (!uuid) return false;
	int oi = 0;
	for (int i = 0; i < 36; i++) {
		char c = uuid[i];
		if (c == '\0') return false;
		if (i == 8 || i == 13 || i == 18 || i == 23) {
			if (c != '-') return false;
			continue;
		}
		if (i == 14) {
			if (c < '1' || c > '8') return false;
		} else if (i == 19) {
			if (c != '8' && c != '9' && c != 'a' && c != 'b') return false;
		} else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
			return false;
		}
		out[oi++] = c;
	}
	if (uuid[36] != '\0' || oi != 32) return false;
	out[32] = '\0';
	return true;
}

static bool is_valid_env_name(const char *s) {
	if (!s || !s[0]) return false;
	unsigned char c0 = (unsigned char)s[0];
	if (!(isalpha(c0) || c0 == '_')) return false;
	size_t len = 1;
	for (; s[len] != '\0'; len++) {
		if (len >= MAX_ENV_KEY_BYTES) return false;
		unsigned char c = (unsigned char)s[len];
		if (!(isalnum(c) || c == '_')) return false;
	}
	return true;
}

static bool is_valid_utf8_no_surrogate(const char *s, size_t len) {
	size_t i = 0;
	while (i < len) {
		unsigned char c = (unsigned char)s[i];
		if (c == 0) return false;
		if (c < 0x80) {
			i++;
		} else if ((c & 0xE0) == 0xC0) {
			if (i + 1 >= len) return false;
			unsigned char c1 = (unsigned char)s[i + 1];
			if ((c1 & 0xC0) != 0x80) return false;
			uint32_t cp = ((uint32_t)(c & 0x1F) << 6) | (uint32_t)(c1 & 0x3F);
			if (cp < 0x80) return false;
			i += 2;
		} else if ((c & 0xF0) == 0xE0) {
			if (i + 2 >= len) return false;
			unsigned char c1 = (unsigned char)s[i + 1];
			unsigned char c2 = (unsigned char)s[i + 2];
			if ((c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80) return false;
			uint32_t cp = ((uint32_t)(c & 0x0F) << 12) | ((uint32_t)(c1 & 0x3F) << 6) | (uint32_t)(c2 & 0x3F);
			if (cp < 0x800 || (cp >= 0xD800 && cp <= 0xDFFF)) return false;
			i += 3;
		} else if ((c & 0xF8) == 0xF0) {
			if (i + 3 >= len) return false;
			unsigned char c1 = (unsigned char)s[i + 1];
			unsigned char c2 = (unsigned char)s[i + 2];
			unsigned char c3 = (unsigned char)s[i + 3];
			if ((c1 & 0xC0) != 0x80 || (c2 & 0xC0) != 0x80 || (c3 & 0xC0) != 0x80) return false;
			uint32_t cp = ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(c1 & 0x3F) << 12) |
				((uint32_t)(c2 & 0x3F) << 6) | (uint32_t)(c3 & 0x3F);
			if (cp < 0x10000 || cp > 0x10FFFF) return false;
			i += 4;
		} else {
			return false;
		}
	}
	return true;
}

static bool is_valid_abs_path(const char *s, size_t len) {
	if (!s || len == 0 || len > MAX_CWD_BYTES || s[0] != '/') return false;
	if (!is_valid_utf8_no_surrogate(s, len)) return false;
	if (len == 1) return true;
	const char *p = s + 1;
	while (*p != '\0') {
		const char *slash = strchr(p, '/');
		size_t plen = slash ? (size_t)(slash - p) : strlen(p);
		if (plen == 0) return false;
		if ((plen == 1 && p[0] == '.') || (plen == 2 && p[0] == '.' && p[1] == '.')) return false;
		if (!slash) break;
		p = slash + 1;
		if (*p == '\0') return false;
	}
	return true;
}

static bool has_non_ws(const char *s) {
	for (; *s != '\0'; s++) {
		unsigned char c = (unsigned char)*s;
		if (!(c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f')) return true;
	}
	return false;
}

static char *read_stdin_bounded(size_t max_bytes, size_t *out_len) {
	size_t cap = 4096;
	char *buf = malloc(cap);
	if (!buf) return NULL;
	size_t len = 0;
	struct timespec start;
	clock_gettime(CLOCK_MONOTONIC, &start);
	for (;;) {
		struct timespec now;
		clock_gettime(CLOCK_MONOTONIC, &now);
		long long elapsed_ms = (long long)(now.tv_sec - start.tv_sec) * 1000LL + (now.tv_nsec - start.tv_nsec) / 1000000LL;
		int rem = (int)(STDIN_TIMEOUT_MS - elapsed_ms);
		if (rem <= 0) {
			explicit_bzero(buf, len);
			free(buf);
			return NULL;
		}
		struct pollfd pfd = { .fd = STDIN_FILENO, .events = POLLIN };
		int pr = poll(&pfd, 1, rem);
		if (pr < 0) {
			if (errno == EINTR) continue;
			explicit_bzero(buf, len);
			free(buf);
			return NULL;
		}
		if (pr == 0) {
			explicit_bzero(buf, len);
			free(buf);
			return NULL;
		}
		if (len + 1 >= cap) {
			size_t next = cap * 2;
			if (next > max_bytes + 2) next = max_bytes + 2;
			char *grown = realloc(buf, next);
			if (!grown) {
				explicit_bzero(buf, len);
				free(buf);
				return NULL;
			}
			buf = grown;
			cap = next;
		}
		ssize_t n = read(STDIN_FILENO, buf + len, cap - 1 - len);
		if (n < 0) {
			if (errno == EINTR) continue;
			explicit_bzero(buf, len);
			free(buf);
			return NULL;
		}
		if (n == 0) break;
		len += (size_t)n;
		if (len > max_bytes) {
			explicit_bzero(buf, len);
			free(buf);
			return NULL;
		}
	}
	buf[len] = '\0';
	if (out_len) *out_len = len;
	return buf;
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

static void secure_free(char *s) {
	if (!s) return;
	explicit_bzero(s, strlen(s));
	free(s);
}

static char *parse_json_string(const char **p, size_t *out_len) {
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
		if (c == '"') {
			if (!is_valid_utf8_no_surrogate(out, len)) {
				explicit_bzero(out, len);
				free(out);
				return NULL;
			}
			if (out_len) *out_len = len;
			return out;
		}
		if (c < 0x20) {
			explicit_bzero(out, len);
			free(out);
			return NULL;
		}
		if (c != '\\') {
			if (len + 2 > cap) {
				size_t next = cap * 2;
				char *grown = realloc(out, next);
				if (!grown) {
					explicit_bzero(out, len);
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
			explicit_bzero(out, len);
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
					explicit_bzero(out, len);
					free(out);
					return NULL;
				}
				*p += 4;
				if (cp >= 0xD800 && cp <= 0xDBFF) {
					if ((*p)[0] != '\\' || (*p)[1] != 'u') {
						explicit_bzero(out, len);
						free(out);
						return NULL;
					}
					uint32_t low = 0;
					if (!parse_hex4(*p + 2, &low) || low < 0xDC00 || low > 0xDFFF) {
						explicit_bzero(out, len);
						free(out);
						return NULL;
					}
					*p += 6;
					cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
				} else if (cp >= 0xDC00 && cp <= 0xDFFF) {
					explicit_bzero(out, len);
					free(out);
					return NULL;
				}
				break;
			}
			default:
				explicit_bzero(out, len);
				free(out);
				return NULL;
		}
		if (cp == 0) {
			explicit_bzero(out, len);
			free(out);
			return NULL;
		}
		if (!append_utf8(&out, &len, &cap, cp)) {
			explicit_bzero(out, len);
			free(out);
			return NULL;
		}
	}
	explicit_bzero(out, len);
	free(out);
	return NULL;
}

static bool parse_json_int64(const char **p, long long *out) {
	skip_ws(p);
	const char *s = *p;
	if (*s == '-') s++;
	if (!isdigit((unsigned char)*s)) return false;
	if (*s == '0' && isdigit((unsigned char)s[1])) return false;
	char *end = NULL;
	errno = 0;
	long long v = strtoll(*p, &end, 10);
	if (errno != 0 || end == *p || *end == '.' || *end == 'e' || *end == 'E') return false;
	*p = end;
	*out = v;
	return true;
}

struct run_request {
	char *schema;
	char *worker_id;
	char *command_id;
	long long uid;
	long long gid;
	char *command;
	size_t command_len;
	char *cwd;
	size_t cwd_len;
	char **envp;
	size_t env_count;
	bool timeout_is_null;
	long long timeout_ms;
};

static void free_run_request(struct run_request *r) {
	secure_free(r->schema);
	secure_free(r->worker_id);
	secure_free(r->command_id);
	secure_free(r->command);
	secure_free(r->cwd);
	if (r->envp) {
		for (size_t i = 0; i < r->env_count; i++) secure_free(r->envp[i]);
		free(r->envp);
	}
	memset(r, 0, sizeof(*r));
}

static bool parse_env_object(const char **p, struct run_request *req) {
	skip_ws(p);
	if (**p != '{') return false;
	(*p)++;
	skip_ws(p);
	char **envp = calloc(MAX_ENV_ENTRIES + 1, sizeof(char *));
	if (!envp) return false;
	size_t count = 0;
	if (**p == '}') {
		(*p)++;
		req->envp = envp;
		req->env_count = 0;
		return true;
	}
	for (;;) {
		size_t klen = 0, vlen = 0;
		char *key = parse_json_string(p, &klen);
		if (!key) goto fail;
		if (!is_valid_env_name(key)) {
			secure_free(key);
			goto fail;
		}
		skip_ws(p);
		if (**p != ':') {
			secure_free(key);
			goto fail;
		}
		(*p)++;
		char *val = parse_json_string(p, &vlen);
		if (!val || vlen > MAX_ENV_VAL_BYTES) {
			secure_free(key);
			secure_free(val);
			goto fail;
		}
		size_t pair_len = klen + 1 + vlen + 1;
		char *pair = malloc(pair_len);
		if (!pair) {
			secure_free(key);
			secure_free(val);
			goto fail;
		}
		memcpy(pair, key, klen);
		pair[klen] = '=';
		memcpy(pair + klen + 1, val, vlen);
		pair[klen + 1 + vlen] = '\0';
		bool replaced = false;
		for (size_t i = 0; i < count; i++) {
			if (strncmp(envp[i], key, klen) == 0 && envp[i][klen] == '=') {
				secure_free(envp[i]);
				envp[i] = pair;
				replaced = true;
				break;
			}
		}
		secure_free(key);
		secure_free(val);
		if (!replaced) {
			if (count >= MAX_ENV_ENTRIES) {
				secure_free(pair);
				goto fail;
			}
			envp[count++] = pair;
		}
		skip_ws(p);
		if (**p == ',') {
			(*p)++;
			continue;
		}
		if (**p == '}') {
			(*p)++;
			envp[count] = NULL;
			req->envp = envp;
			req->env_count = count;
			return true;
		}
		goto fail;
	}
fail:
	for (size_t i = 0; i < count; i++) secure_free(envp[i]);
	free(envp);
	return false;
}

static bool parse_run_request(const char *json, struct run_request *req) {
	memset(req, 0, sizeof(*req));
	const char *p = json;
	skip_ws(&p);
	if (*p != '{') return false;
	p++;
	skip_ws(&p);
	if (*p == '}') return false;
	unsigned seen = 0;
	for (;;) {
		size_t klen = 0;
		char *key = parse_json_string(&p, &klen);
		if (!key) goto fail;
		skip_ws(&p);
		if (*p != ':') {
			secure_free(key);
			goto fail;
		}
		p++;
		skip_ws(&p);
		bool ok = false;
		if (strcmp(key, "schema") == 0 && !(seen & (1U << 0))) {
			seen |= (1U << 0);
			req->schema = parse_json_string(&p, NULL);
			ok = req->schema != NULL;
		} else if (strcmp(key, "workerId") == 0 && !(seen & (1U << 1))) {
			seen |= (1U << 1);
			req->worker_id = parse_json_string(&p, NULL);
			ok = req->worker_id != NULL;
		} else if (strcmp(key, "commandId") == 0 && !(seen & (1U << 2))) {
			seen |= (1U << 2);
			req->command_id = parse_json_string(&p, NULL);
			ok = req->command_id != NULL;
		} else if (strcmp(key, "uid") == 0 && !(seen & (1U << 3))) {
			seen |= (1U << 3);
			ok = parse_json_int64(&p, &req->uid);
		} else if (strcmp(key, "gid") == 0 && !(seen & (1U << 4))) {
			seen |= (1U << 4);
			ok = parse_json_int64(&p, &req->gid);
		} else if (strcmp(key, "command") == 0 && !(seen & (1U << 5))) {
			seen |= (1U << 5);
			req->command = parse_json_string(&p, &req->command_len);
			ok = req->command != NULL;
		} else if (strcmp(key, "cwd") == 0 && !(seen & (1U << 6))) {
			seen |= (1U << 6);
			req->cwd = parse_json_string(&p, &req->cwd_len);
			ok = req->cwd != NULL;
		} else if (strcmp(key, "environment") == 0 && !(seen & (1U << 7))) {
			seen |= (1U << 7);
			ok = parse_env_object(&p, req);
		} else if (strcmp(key, "timeoutMs") == 0 && !(seen & (1U << 8))) {
			seen |= (1U << 8);
			if (strncmp(p, "null", 4) == 0 && !isalnum((unsigned char)p[4])) {
				p += 4;
				req->timeout_is_null = true;
				ok = true;
			} else {
				req->timeout_is_null = false;
				ok = parse_json_int64(&p, &req->timeout_ms);
			}
		}
		secure_free(key);
		if (!ok) goto fail;
		skip_ws(&p);
		if (*p == ',') {
			p++;
			continue;
		}
		if (*p == '}') {
			p++;
			break;
		}
		goto fail;
	}
	skip_ws(&p);
	if (*p != '\0') goto fail;
	if (seen != ((1U << 9) - 1U)) goto fail;
	if (strcmp(req->schema, "qorpera.coding-guest-run/v1") != 0) goto fail;
	if (req->uid < MIN_SESSION_UID || req->uid > MAX_SESSION_UID) goto fail;
	if (req->gid < MIN_SESSION_UID || req->gid > MAX_SESSION_UID) goto fail;
	if (req->command_len == 0 || req->command_len > MAX_COMMAND_BYTES || !has_non_ws(req->command)) goto fail;
	if (!is_valid_abs_path(req->cwd, req->cwd_len)) goto fail;
	if (!req->timeout_is_null && (req->timeout_ms < 1000LL || req->timeout_ms > MAX_SAFE_INT)) goto fail;
	return true;
fail:
	free_run_request(req);
	return false;
}

static bool write_all(int fd, const char *buf, size_t len) {
	size_t off = 0;
	while (off < len) {
		ssize_t w = write(fd, buf + off, len - off);
		if (w < 0) {
			if (errno == EINTR) continue;
			return false;
		}
		if (w == 0) return false;
		off += (size_t)w;
	}
	return true;
}

struct ring_writer {
	char output_dir[PATH_MAX];
	long long kept[RING_MAX_SEGMENTS + 2];
	int kept_count;
	int fd;
	long long written;
	long long end;
	bool broken;
};

static void ring_init(struct ring_writer *rw, const char *output_dir) {
	memset(rw, 0, sizeof(*rw));
	snprintf(rw->output_dir, sizeof(rw->output_dir), "%s", output_dir);
	rw->fd = -1;
}

static bool ring_rotate(struct ring_writer *rw) {
	if (rw->fd >= 0) {
		close(rw->fd);
		rw->fd = -1;
	}
	char path[PATH_MAX];
	int n = snprintf(path, sizeof(path), "%s/%016lld.out", rw->output_dir, rw->end);
	if (n < 0 || (size_t)n >= sizeof(path)) return false;
	rw->fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (rw->fd < 0) return false;
	rw->written = 0;
	rw->kept[rw->kept_count++] = rw->end;
	while (rw->kept_count > RING_MAX_SEGMENTS) {
		long long oldest = rw->kept[0];
		memmove(&rw->kept[0], &rw->kept[1], (size_t)(rw->kept_count - 1) * sizeof(rw->kept[0]));
		rw->kept_count--;
		char old_path[PATH_MAX];
		int m = snprintf(old_path, sizeof(old_path), "%s/%016lld.out", rw->output_dir, oldest);
		if (m < 0 || (size_t)m >= sizeof(old_path)) return false;
		if (unlink(old_path) != 0) return false;
	}
	return true;
}

static bool ring_write(struct ring_writer *rw, const char *data, size_t len) {
	if (rw->broken) return false;
	size_t at = 0;
	while (at < len) {
		if (rw->fd < 0 || rw->written >= RING_SEGMENT_BYTES) {
			if (!ring_rotate(rw)) {
				rw->broken = true;
				return false;
			}
		}
		long long space = RING_SEGMENT_BYTES - rw->written;
		size_t chunk = len - at;
		if ((long long)chunk > space) chunk = (size_t)space;
		if (!write_all(rw->fd, data + at, chunk)) {
			rw->broken = true;
			return false;
		}
		rw->written += (long long)chunk;
		rw->end += (long long)chunk;
		at += chunk;
	}
	return true;
}

static void ring_close(struct ring_writer *rw) {
	if (rw->fd >= 0) {
		close(rw->fd);
		rw->fd = -1;
	}
}

static const char *signal_name(int sig) {
	switch (sig) {
		case SIGHUP: return "SIGHUP";
		case SIGINT: return "SIGINT";
		case SIGQUIT: return "SIGQUIT";
		case SIGILL: return "SIGILL";
		case SIGTRAP: return "SIGTRAP";
		case SIGABRT: return "SIGABRT";
		case SIGBUS: return "SIGBUS";
		case SIGFPE: return "SIGFPE";
		case SIGKILL: return "SIGKILL";
		case SIGUSR1: return "SIGUSR1";
		case SIGSEGV: return "SIGSEGV";
		case SIGUSR2: return "SIGUSR2";
		case SIGPIPE: return "SIGPIPE";
		case SIGALRM: return "SIGALRM";
		case SIGTERM: return "SIGTERM";
#ifdef SIGSTKFLT
		case SIGSTKFLT: return "SIGSTKFLT";
#endif
		case SIGCHLD: return "SIGCHLD";
		case SIGCONT: return "SIGCONT";
		case SIGSTOP: return "SIGSTOP";
		case SIGTSTP: return "SIGTSTP";
		case SIGTTIN: return "SIGTTIN";
		case SIGTTOU: return "SIGTTOU";
		case SIGURG: return "SIGURG";
		case SIGXCPU: return "SIGXCPU";
		case SIGXFSZ: return "SIGXFSZ";
		case SIGVTALRM: return "SIGVTALRM";
		case SIGPROF: return "SIGPROF";
#ifdef SIGWINCH
		case SIGWINCH: return "SIGWINCH";
#endif
#ifdef SIGIO
		case SIGIO: return "SIGIO";
#endif
#ifdef SIGPWR
		case SIGPWR: return "SIGPWR";
#endif
		case SIGSYS: return "SIGSYS";
		default: return "SIGKILL";
	}
}

static const char *errno_code_name(int err) {
	switch (err) {
		case ENOENT: return "ENOENT";
		case EACCES: return "EACCES";
		case ENOTDIR: return "ENOTDIR";
		case EPERM: return "EPERM";
		case ENOMEM: return "ENOMEM";
		case E2BIG: return "E2BIG";
		case ELOOP: return "ELOOP";
		case ENAMETOOLONG: return "ENAMETOOLONG";
		case EAGAIN: return "EAGAIN";
		default: return "UNKNOWN";
	}
}

static bool write_exit_json(const char *output_dir, bool has_code, int code, int sig) {
	char tmp_path[PATH_MAX], final_path[PATH_MAX];
	int n1 = snprintf(tmp_path, sizeof(tmp_path), "%s/exit.json.%d.tmp", output_dir, (int)getpid());
	int n2 = snprintf(final_path, sizeof(final_path), "%s/exit.json", output_dir);
	if (n1 < 0 || (size_t)n1 >= sizeof(tmp_path) || n2 < 0 || (size_t)n2 >= sizeof(final_path)) return false;

	char json[128];
	int jlen;
	if (has_code) {
		jlen = snprintf(json, sizeof(json), "{\"code\":%d,\"signal\":null}", code);
	} else {
		jlen = snprintf(json, sizeof(json), "{\"code\":null,\"signal\":\"%s\"}", signal_name(sig));
	}
	if (jlen < 0 || (size_t)jlen >= sizeof(json)) return false;

	int fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
	if (fd < 0) return false;
	bool ok = write_all(fd, json, (size_t)jlen) && fsync(fd) == 0;
	if (close(fd) != 0) ok = false;
	if (!ok) {
		unlink(tmp_path);
		return false;
	}
	if (rename(tmp_path, final_path) != 0) {
		unlink(tmp_path);
		return false;
	}
	int dfd = open(output_dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
	if (dfd >= 0) {
		(void)fsync(dfd);
		close(dfd);
	}
	return true;
}

static int refuse(const char *code) {
	fprintf(stderr, "CODING_GUEST_RELAY_REFUSED %s\n", code);
	return RELAY_REFUSED;
}

int main(int argc, char **argv) {
	if (argc != 3 || !is_hex32(argv[1]) || !is_hex32(argv[2])) {
		return refuse("CODING_GUEST_ARGUMENTS_INVALID");
	}
	const char *worker_arg = argv[1];
	const char *command_arg = argv[2];

	size_t raw_len = 0;
	char *raw = read_stdin_bounded(MAX_INPUT_BYTES, &raw_len);
	close(STDIN_FILENO);
	if (!raw) return refuse("CODING_GUEST_REQUEST_INVALID");

	struct run_request req;
	bool parsed = parse_run_request(raw, &req);
	explicit_bzero(raw, raw_len);
	free(raw);
	if (!parsed) return refuse("CODING_GUEST_REQUEST_INVALID");

	char w32[33], c32[33];
	if (!uuid_to_compact(req.worker_id, w32) || !uuid_to_compact(req.command_id, c32) ||
		strcmp(w32, worker_arg) != 0 || strcmp(c32, command_arg) != 0) {
		free_run_request(&req);
		return refuse("CODING_GUEST_REQUEST_INVALID");
	}
	if ((uid_t)req.uid != getuid()) {
		free_run_request(&req);
		return refuse("CODING_GUEST_RELAY_USER_INVALID");
	}

	char cmd_dir[PATH_MAX], output_dir[PATH_MAX], cancel_path[PATH_MAX];
	int dlen = snprintf(cmd_dir, sizeof(cmd_dir), "%s/sessions/%s/commands/%s", STATE_ROOT, w32, c32);
	int olen = snprintf(output_dir, sizeof(output_dir), "%s/output", cmd_dir);
	int clen = snprintf(cancel_path, sizeof(cancel_path), "%s/cancel.json", cmd_dir);
	if (dlen < 0 || (size_t)dlen >= sizeof(cmd_dir) || olen < 0 || (size_t)olen >= sizeof(output_dir) ||
		clen < 0 || (size_t)clen >= sizeof(cancel_path)) {
		free_run_request(&req);
		return refuse("CODING_GUEST_OUTPUT_INVALID");
	}

	struct stat st;
	if (lstat(output_dir, &st) != 0 || !S_ISDIR(st.st_mode)) {
		free_run_request(&req);
		return refuse("CODING_GUEST_OUTPUT_INVALID");
	}
	if (lstat(cancel_path, &st) == 0) {
		free_run_request(&req);
		return 0;
	}

	struct sigaction sa;
	memset(&sa, 0, sizeof(sa));
	sa.sa_handler = on_sigterm;
	sigemptyset(&sa.sa_mask);
	sigaction(SIGTERM, &sa, NULL);
	signal(SIGPIPE, SIG_IGN);

	int out_pipe[2] = { -1, -1 };
	int err_pipe[2] = { -1, -1 };
	int exec_pipe[2] = { -1, -1 };
	if (pipe2(out_pipe, O_CLOEXEC) != 0 || pipe2(err_pipe, O_CLOEXEC) != 0 || pipe2(exec_pipe, O_CLOEXEC) != 0) {
		if (out_pipe[0] >= 0) close(out_pipe[0]);
		if (out_pipe[1] >= 0) close(out_pipe[1]);
		if (err_pipe[0] >= 0) close(err_pipe[0]);
		if (err_pipe[1] >= 0) close(err_pipe[1]);
		if (exec_pipe[0] >= 0) close(exec_pipe[0]);
		if (exec_pipe[1] >= 0) close(exec_pipe[1]);
		free_run_request(&req);
		return refuse("CODING_GUEST_SYSTEM_UNCONFIRMED");
	}

	pid_t child = fork();
	if (child < 0) {
		close(out_pipe[0]);
		close(out_pipe[1]);
		close(err_pipe[0]);
		close(err_pipe[1]);
		close(exec_pipe[0]);
		close(exec_pipe[1]);
		free_run_request(&req);
		return refuse("CODING_GUEST_SYSTEM_UNCONFIRMED");
	}

	if (child == 0) {
		signal(SIGTERM, SIG_DFL);
		signal(SIGPIPE, SIG_DFL);
		int devnull = open("/dev/null", O_RDONLY);
		if (devnull >= 0) {
			if (devnull != STDIN_FILENO) {
				dup2(devnull, STDIN_FILENO);
				close(devnull);
			}
		}
		dup2(out_pipe[1], STDOUT_FILENO);
		dup2(err_pipe[1], STDERR_FILENO);
		close(out_pipe[0]);
		close(out_pipe[1]);
		close(err_pipe[0]);
		close(err_pipe[1]);
		close(exec_pipe[0]);
		if (chdir(req.cwd) != 0) {
			int e = errno;
			ssize_t ignored = write(exec_pipe[1], &e, sizeof(e));
			(void)ignored;
			_exit(127);
		}
		char *bash_argv[] = { "/bin/bash", "--noprofile", "--norc", "-c", req.command, NULL };
		execve("/bin/bash", bash_argv, req.envp);
		int e = errno;
		ssize_t ignored = write(exec_pipe[1], &e, sizeof(e));
		(void)ignored;
		_exit(127);
	}

	close(out_pipe[1]);
	close(err_pipe[1]);
	close(exec_pipe[1]);
	free_run_request(&req);

	int exec_errno = 0;
	ssize_t er = read(exec_pipe[0], &exec_errno, sizeof(exec_errno));
	close(exec_pipe[0]);

	struct ring_writer rw;
	ring_init(&rw, output_dir);

	if (er == (ssize_t)sizeof(exec_errno) && exec_errno != 0) {
		close(out_pipe[0]);
		close(err_pipe[0]);
		int wstatus = 0;
		while (waitpid(child, &wstatus, 0) < 0 && errno == EINTR) {}
		char msg[128];
		int mlen = snprintf(msg, sizeof(msg), "qorpera: the command did not start (%s)\n", errno_code_name(exec_errno));
		if (mlen > 0) (void)ring_write(&rw, msg, (size_t)mlen);
		ring_close(&rw);
		if (rw.broken) return RELAY_REFUSED;
		if (g_stopping) return 143;
		return write_exit_json(output_dir, true, 127, 0) ? 127 : RELAY_REFUSED;
	}

	struct pollfd pfds[2] = {
		{ .fd = out_pipe[0], .events = POLLIN },
		{ .fd = err_pipe[0], .events = POLLIN },
	};
	int open_pipes = 2;
	char buf[32768];
	while (open_pipes > 0) {
		int pr = poll(pfds, 2, -1);
		if (pr < 0) {
			if (errno == EINTR) continue;
			break;
		}
		for (int i = 0; i < 2; i++) {
			if (pfds[i].fd < 0) continue;
			if (pfds[i].revents & (POLLIN | POLLHUP | POLLERR)) {
				ssize_t n = read(pfds[i].fd, buf, sizeof(buf));
				if (n > 0) {
					if (!rw.broken && !ring_write(&rw, buf, (size_t)n)) {
						kill(child, SIGKILL);
					}
				} else if (n == 0 || (n < 0 && errno != EINTR)) {
					close(pfds[i].fd);
					pfds[i].fd = -1;
					open_pipes--;
				}
			}
		}
	}
	if (pfds[0].fd >= 0) close(pfds[0].fd);
	if (pfds[1].fd >= 0) close(pfds[1].fd);

	int status = 0;
	while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}

	ring_close(&rw);
	if (rw.broken) return RELAY_REFUSED;
	if (g_stopping) return 143;

	if (WIFEXITED(status)) {
		int code = WEXITSTATUS(status);
		if (!write_exit_json(output_dir, true, code, 0)) return RELAY_REFUSED;
		return code;
	}
	if (WIFSIGNALED(status)) {
		int sig = WTERMSIG(status);
		if (!write_exit_json(output_dir, false, 0, sig)) return RELAY_REFUSED;
		return 128 + sig;
	}
	return RELAY_REFUSED;
}
