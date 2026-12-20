"""Fail-closed and zero-exposure checks for the Telegram token loader.

Test tokens are assembled at runtime so no token-shaped literal is committed.
"""
import io
import logging
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from telegram_config import (  # noqa: E402
    RedactingFilter,
    TelegramConfigError,
    load_bot_token,
    load_origin_id,
    redact,
)

FAKE = str(10**9 + 23456789) + ":" + ("A" * 20) + ("b_" * 7) + "c"  # synthetic, 35-char secret
SHAPE = re.compile(r"(?<![A-Za-z0-9_-])[0-9]{5,16}:[A-Za-z0-9_-]{30,64}(?![A-Za-z0-9_-])")
ALL_NAMES = ("TELEGRAM_BOT_TOKEN", "TELEGRAM_TOKEN", "BOT_TOKEN", "TELEGRAM_ORIGIN_ID", "TELEGRAM_CHAT_ID", "CHAT_ID")


def clean_env(**kw):
    env = {k: v for k, v in os.environ.items() if k not in ALL_NAMES}
    env.update(kw)
    return env


class LoaderTests(unittest.TestCase):
    def test_missing_fails_closed(self):
        with self.assertRaises(TelegramConfigError):
            load_bot_token({})

    def test_empty_or_whitespace_fails_closed(self):
        for v in ("", "   ", "\n"):
            with self.assertRaises(TelegramConfigError):
                load_bot_token({"TELEGRAM_BOT_TOKEN": v})

    def test_malformed_fails_closed_without_echo(self):
        for v in ("not-a-token", "12345:short", FAKE + " extra", FAKE[:-1] + "!"):
            with self.assertRaises(TelegramConfigError) as cm:
                load_bot_token({"TELEGRAM_BOT_TOKEN": v})
            self.assertNotIn(v.strip(), str(cm.exception))
            self.assertIsNone(SHAPE.search(str(cm.exception)))

    def test_valid_primary_and_legacy_names(self):
        self.assertEqual(load_bot_token({"TELEGRAM_BOT_TOKEN": " " + FAKE + " "}), FAKE)
        self.assertEqual(load_bot_token({"TELEGRAM_TOKEN": FAKE}), FAKE)
        self.assertEqual(load_bot_token({"BOT_TOKEN": FAKE}), FAKE)

    def test_primary_wins_over_legacy(self):
        other = FAKE[:-1] + "d"
        self.assertEqual(load_bot_token({"TELEGRAM_BOT_TOKEN": FAKE, "BOT_TOKEN": other}), FAKE)

    def test_origin_id_required_and_numeric(self):
        with self.assertRaises(TelegramConfigError):
            load_origin_id({})
        with self.assertRaises(TelegramConfigError):
            load_origin_id({"TELEGRAM_ORIGIN_ID": "abc"})
        self.assertEqual(load_origin_id({"TELEGRAM_ORIGIN_ID": "12345"}), 12345)
        self.assertEqual(load_origin_id({"CHAT_ID": "67890"}), 67890)


class RedactionTests(unittest.TestCase):
    def test_redacts_token_and_bot_url(self):
        msg = "GET https://api.telegram.org/bot" + FAKE + "/getUpdates failed; raw=" + FAKE
        out = redact(msg, FAKE)
        self.assertNotIn(FAKE, out)
        self.assertIsNone(SHAPE.search(out))
        self.assertIn("[REDACTED_TELEGRAM_TOKEN]", out)

    def test_logging_filter_redacts(self):
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        handler.addFilter(RedactingFilter(FAKE))
        logger = logging.getLogger("zero_exposure_test")
        logger.handlers = [handler]
        logger.propagate = False
        logger.setLevel(logging.INFO)
        logger.error("url https://api.telegram.org/bot%s/sendMessage", FAKE)
        self.assertNotIn(FAKE, stream.getvalue())
        self.assertIn("[REDACTED_TELEGRAM_TOKEN]", stream.getvalue())


class EntrypointTests(unittest.TestCase):
    """Each bot script must exit non-zero before doing anything when config is missing/malformed."""

    def run_script(self, script, **env):
        return subprocess.run(
            [sys.executable, script], cwd=ROOT, env=clean_env(**env),
            capture_output=True, text=True, timeout=30,
        )

    def test_scripts_fail_closed_when_missing(self):
        for script in ("bot.py", "local_trap.py", "listener.py"):
            p = self.run_script(script)
            self.assertNotEqual(p.returncode, 0, script)
            self.assertIn("fail closed", p.stderr, script + p.stderr)

    def test_scripts_fail_closed_when_malformed_and_do_not_echo(self):
        bad = "123456789:" + "short"
        for script in ("bot.py", "local_trap.py", "listener.py"):
            p = self.run_script(script, TELEGRAM_BOT_TOKEN=bad, TELEGRAM_ORIGIN_ID="1")
            self.assertNotEqual(p.returncode, 0, script)
            self.assertNotIn(bad, p.stderr + p.stdout, script)
            self.assertIn("malformed", p.stderr, script)

    def test_trap_and_listener_require_origin_id(self):
        for script in ("local_trap.py", "listener.py"):
            p = self.run_script(script, TELEGRAM_BOT_TOKEN=FAKE)
            self.assertNotEqual(p.returncode, 0, script)
            self.assertIn("origin chat ID missing", p.stderr, script)
            self.assertNotIn(FAKE, p.stderr + p.stdout, script)


class TrackedSourceTests(unittest.TestCase):
    def test_no_telegram_token_literal_in_tracked_files(self):
        files = subprocess.check_output(["git", "ls-files"], cwd=ROOT, text=True).split()
        binary_alphabet = re.compile(r"[0-9]{5,16}:[A-Z]{26}")
        offenders = []
        for f in files:
            p = ROOT / f
            if not p.is_file():
                continue
            try:
                text = p.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue
            for i, line in enumerate(text.splitlines(), 1):
                if SHAPE.search(line) and not binary_alphabet.search(line):
                    offenders.append(f + ":" + str(i))
        self.assertEqual(offenders, [], "token-shaped literals: " + ", ".join(offenders))


if __name__ == "__main__":
    unittest.main()
