"""Zero-exposure Telegram configuration loader.

The bot token is read only from the process environment. It is never
hardcoded, never logged, and never included in an exception message.
Missing, empty, or malformed values fail closed.
"""
import logging
import os
import re
import sys

# Primary name first, then the legacy names already documented in replit.md.
TOKEN_ENV_NAMES = ("TELEGRAM_BOT_TOKEN", "TELEGRAM_TOKEN", "BOT_TOKEN")
ORIGIN_ENV_NAMES = ("TELEGRAM_ORIGIN_ID", "TELEGRAM_CHAT_ID", "CHAT_ID")

_TOKEN_RE = re.compile(r"^[0-9]{5,16}:[A-Za-z0-9_-]{30,64}$")
_TOKEN_SHAPE_RE = re.compile(r"(?<![A-Za-z0-9_-])[0-9]{5,16}:[A-Za-z0-9_-]{30,64}(?![A-Za-z0-9_-])")
_BOT_URL_RE = re.compile(r"(https://api\.telegram\.org/(?:file/)?)bot[^/\s\"']+", re.IGNORECASE)

REDACTED = "[REDACTED_TELEGRAM_TOKEN]"


class TelegramConfigError(RuntimeError):
    """Raised when Telegram configuration is missing or malformed."""


def redact(text, token=None):
    """Return text with any Telegram token or bot URL token removed."""
    s = str(text)
    if token:
        s = s.replace(token, REDACTED)
    s = _BOT_URL_RE.sub(r"\1bot" + REDACTED, s)
    s = _TOKEN_SHAPE_RE.sub(REDACTED, s)
    return s


def load_bot_token(environ=None):
    env = os.environ if environ is None else environ
    for name in TOKEN_ENV_NAMES:
        value = (env.get(name) or "").strip()
        if not value:
            continue
        if not _TOKEN_RE.match(value):
            raise TelegramConfigError(
                f"{name} is set but malformed; refusing to start (fail closed)."
            )
        return value
    raise TelegramConfigError(
        "Telegram bot token missing: set TELEGRAM_BOT_TOKEN (or legacy TELEGRAM_TOKEN / BOT_TOKEN) "
        "in the runtime secret store; refusing to start (fail closed)."
    )


def load_origin_id(environ=None):
    env = os.environ if environ is None else environ
    for name in ORIGIN_ENV_NAMES:
        value = (env.get(name) or "").strip()
        if not value:
            continue
        if not re.fullmatch(r"-?[0-9]{1,20}", value):
            raise TelegramConfigError(f"{name} is set but not a numeric chat ID; refusing to start (fail closed).")
        return int(value)
    raise TelegramConfigError(
        "Telegram origin chat ID missing: set TELEGRAM_ORIGIN_ID (or TELEGRAM_CHAT_ID / CHAT_ID); "
        "refusing to start (fail closed)."
    )


class RedactingFilter(logging.Filter):
    """Scrub tokens from every log record that passes through."""

    def __init__(self, token=None):
        super().__init__()
        self._token = token

    def filter(self, record):
        try:
            msg = record.getMessage()
        except Exception:
            msg = str(record.msg)
        record.msg = redact(msg, self._token)
        record.args = None
        if record.exc_text:
            record.exc_text = redact(record.exc_text, self._token)
        return True


def install_log_redaction(token=None):
    """Attach redaction to the root logger, its handlers, and uncaught exceptions."""
    flt = RedactingFilter(token)
    root = logging.getLogger()
    root.addFilter(flt)
    for h in root.handlers:
        h.addFilter(flt)
    for name in ("TeleBot", "telebot", "urllib3", "requests"):
        logging.getLogger(name).addFilter(flt)

    previous = sys.excepthook

    def hook(exc_type, exc, tb):
        import traceback
        text = "".join(traceback.format_exception(exc_type, exc, tb))
        sys.stderr.write(redact(text, token))

    sys.excepthook = hook
    return flt


def fail_closed_exit(err):
    sys.stderr.write(redact(f"FATAL: {err}") + "\n")
    sys.exit(1)
