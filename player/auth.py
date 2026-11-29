"""Telegram initData verification. No browser-provided user ID is trusted."""

import hashlib
import hmac
import json
import re
import time
from urllib.parse import parse_qsl, urlsplit


def public_origin(value: str) -> str:
    parsed = urlsplit(value)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
            or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", parsed.hostname)
            or any(character.isspace() for character in value) or "\\" in value):
        raise ValueError("Плееру нужен HTTPS URL без пути, параметров и пароля.")
    if parsed.port is not None and not 1 <= parsed.port <= 65535:
        raise ValueError("Некорректный порт плеера.")
    port = parsed.port
    return f"https://{parsed.hostname.lower()}" + (f":{port}" if port not in {None, 443} else "")


def verify_init_data(value: str, token: str, *, now: float | None = None, max_age: int = 3600) -> dict:
    if not isinstance(value, str) or not value or len(value) > 16384:
        raise ValueError("Откройте плеер через Telegram.")
    try:
        pairs = parse_qsl(value, keep_blank_values=True, strict_parsing=True, errors="strict")
        fields = dict(pairs)
        if len(fields) != len(pairs) or any(not key for key in fields):
            raise ValueError("Повторяющиеся поля авторизации.")
        received = fields.pop("hash")
        if not re.fullmatch(r"[0-9a-f]{64}", received):
            raise ValueError("Некорректная подпись.")
        data = "\n".join(f"{key}={fields[key]}" for key in sorted(fields))
        secret = hmac.new(b"WebAppData", token.encode(), hashlib.sha256).digest()
        expected = hmac.new(secret, data.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, received):
            raise ValueError("Некорректная подпись Telegram.")
        issued = int(fields["auth_date"])
        age = (time.time() if now is None else now) - issued
        if age < -30 or age > max_age:
            raise ValueError("Авторизация устарела. Откройте плеер заново.")
        user = json.loads(fields["user"])
        if not isinstance(user, dict) or type(user.get("id")) is not int or not 0 < user["id"] < 2**63:
            raise ValueError("Некорректный пользователь Telegram.")
    except (KeyError, UnicodeError, json.JSONDecodeError, TypeError) as exc:
        raise ValueError("Некорректные данные Telegram.") from exc
    return {key: user[key] for key in ("id", "first_name", "username") if key in user}
