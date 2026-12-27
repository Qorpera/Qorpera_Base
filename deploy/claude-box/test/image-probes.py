#!/usr/bin/env python3
"""The proof's measuring copies of the image's own entry and shell client: IN holds the image's two files, OUT gets the
copies. Each change must fit exactly once, so a copy never differs from the image's file in anything else.
Usage: image-probes.py IN OUT PROBE-HEAD"""
import pathlib
import re
import sys

given, out, head = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3])
entry = (given / "qorpera-native-isolation-child.mjs").read_text()
client = (given / "qorpera-claude-home-shell.mjs").read_text()


def changed(name, pattern, by):
    text, count = re.subn(pattern, by, entry)
    if count != 1:
        sys.exit(f"{name}: the image's entry has {count} places for the change")
    (out / name).write_text(text)


changed("entry-without-key.mjs", r'process\.env\.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR==="3"', "false")
changed(
    "entry-asked.mjs",
    r"(\w+)\.pipe\((\w+)\),?;?\s*\2\.pipe\(\1\)",
    r'\1.once("data",first=>process.stderr.write(`ASKED ${String(first).split("\\r\\n")[0]}\\n`)),\1.pipe(\2),\2.pipe(\1)',
)
(out / "client-probe.mjs").write_text(head.read_text() + client)
