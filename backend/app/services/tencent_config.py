"""腾讯文档配置读写（SystemConfig 单键存储）。

凭据与轮询配置都存于 system_config(key='tencent_docs')，不在代码里写死 .env，
管理员可在设置页填写 app_id/secret，token 30 天过期自行续期。
"""
import base64
import hashlib
import json
from datetime import datetime, timedelta, timezone
from threading import Lock

from cryptography.fernet import Fernet, InvalidToken

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.system import SystemConfig

CONFIG_KEY = "tencent_docs"
POLL_STATE_KEY = "tencent_poll_state"
API_USAGE_KEY = "tencent_api_usage"
SCREEN_ORDER_KEY = "screen_order"
# China Standard Time is a fixed UTC+8 offset.  Keeping the business day here
# makes the counter independent of the server/container time zone.
CHINA_TIMEZONE = timezone(timedelta(hours=8), "Asia/Shanghai")
_api_usage_lock = Lock()
_TOKEN_PREFIX = "enc:v1:"


def _token_cipher() -> Fernet:
    digest = hashlib.sha256(settings.JWT_SECRET.encode("utf-8")).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def _encrypt_access_token(token: str) -> str:
    if not token or token.startswith(_TOKEN_PREFIX):
        return token
    encrypted = _token_cipher().encrypt(token.encode("utf-8")).decode("ascii")
    return f"{_TOKEN_PREFIX}{encrypted}"


def _decrypt_access_token(token: str) -> str:
    if not token or not token.startswith(_TOKEN_PREFIX):
        return token
    try:
        payload = token.removeprefix(_TOKEN_PREFIX).encode("ascii")
        return _token_cipher().decrypt(payload).decode("utf-8")
    except (InvalidToken, UnicodeDecodeError, ValueError):
        # A JWT secret rotation invalidates the encryption key. Treat the
        # credential as unavailable instead of sending ciphertext to Tencent.
        return ""


def _cfg_key(screen_id: int | None = None) -> str:
    return f"{CONFIG_KEY}:{int(screen_id)}" if screen_id is not None else CONFIG_KEY


def _poll_key(screen_id: int | None = None) -> str:
    return f"{POLL_STATE_KEY}:{int(screen_id)}" if screen_id is not None else POLL_STATE_KEY


def _is_primary_screen(db, screen_id: int) -> bool:
    from app.models.document import Document

    first = (
        db.query(Document.id)
        .filter(Document.doc_type == "welding_db", Document.is_deleted.is_(False))
        .order_by(Document.id.asc())
        .first()
    )
    return bool(first and first[0] == int(screen_id))


def _lazy_migrate_legacy_row(db, legacy_key: str, scoped_key: str, screen_id: int):
    row = db.query(SystemConfig).filter_by(key=scoped_key).first()
    if row is not None:
        return row
    if not _is_primary_screen(db, screen_id):
        return None
    legacy = db.query(SystemConfig).filter_by(key=legacy_key).first()
    if legacy is None or not legacy.value:
        return None
    copied = SystemConfig(key=scoped_key, value=legacy.value)
    db.add(copied)
    db.commit()
    return copied


def get_cfg(db, screen_id: int | None = None) -> dict:
    key = _cfg_key(screen_id)
    row = db.query(SystemConfig).filter_by(key=key).first()
    if row is None and screen_id is not None:
        row = _lazy_migrate_legacy_row(db, CONFIG_KEY, key, screen_id)
    if not row or not row.value:
        return {}
    try:
        data = json.loads(row.value)
        if isinstance(data, dict) and isinstance(data.get("access_token"), str):
            data["access_token"] = _decrypt_access_token(data["access_token"])
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_cfg(db, data: dict, screen_id: int | None = None) -> None:
    key = _cfg_key(screen_id)
    row = db.query(SystemConfig).filter_by(key=key).first()
    if row is None:
        row = SystemConfig(key=key, value="")
        db.add(row)
    stored = dict(data)
    if isinstance(stored.get("access_token"), str):
        stored["access_token"] = _encrypt_access_token(stored["access_token"])
    row.value = json.dumps(stored, ensure_ascii=False)
    db.commit()


def migrate_access_token_encryption(db) -> bool:
    """Encrypt legacy plaintext tokens once during application startup."""
    rows = (
        db.query(SystemConfig)
        .filter(
            (SystemConfig.key == CONFIG_KEY)
            | (SystemConfig.key.like(f"{CONFIG_KEY}:%"))
        )
        .all()
    )
    changed = False
    for row in rows:
        if not row or not row.value:
            continue
        try:
            stored = json.loads(row.value)
        except (TypeError, ValueError):
            continue
        token = stored.get("access_token") if isinstance(stored, dict) else None
        if not isinstance(token, str) or not token or token.startswith(_TOKEN_PREFIX):
            continue
        stored["access_token"] = _encrypt_access_token(token)
        row.value = json.dumps(stored, ensure_ascii=False)
        changed = True
    if changed:
        db.commit()
    return changed


def update_cfg(db, patch: dict, screen_id: int | None = None) -> dict:
    cfg = get_cfg(db, screen_id=screen_id)
    cfg.update(patch)
    save_cfg(db, cfg, screen_id=screen_id)
    return cfg


def get_poll_state(db, screen_id: int | None = None) -> dict:
    key = _poll_key(screen_id)
    row = db.query(SystemConfig).filter_by(key=key).first()
    if row is None and screen_id is not None:
        row = _lazy_migrate_legacy_row(db, POLL_STATE_KEY, key, screen_id)
    if not row or not row.value:
        return {}
    try:
        return json.loads(row.value)
    except Exception:
        return {}


def set_poll_state(db, data: dict, screen_id: int | None = None) -> None:
    key = _poll_key(screen_id)
    row = db.query(SystemConfig).filter_by(key=key).first()
    if row is None:
        row = SystemConfig(key=key, value="")
        db.add(row)
    row.value = json.dumps(data, ensure_ascii=False)
    db.commit()


def update_poll_state(db, patch: dict, screen_id: int | None = None) -> dict:
    """Merge polling metadata without losing an existing incremental cursor."""
    state = get_poll_state(db, screen_id=screen_id)
    state.update(patch)
    set_poll_state(db, state, screen_id=screen_id)
    return state


def clear_poll_state(db, screen_id: int | None = None) -> None:
    """Reset the cursor after the configured source workbook changes."""
    set_poll_state(db, {}, screen_id=screen_id)


def delete_screen_config(db, screen_id: int) -> None:
    """Remove persisted Tencent configuration and polling state for a deleted screen."""
    keys = [_cfg_key(screen_id), _poll_key(screen_id)]
    db.query(SystemConfig).filter(SystemConfig.key.in_(keys)).delete(synchronize_session=False)
    db.commit()


def get_screen_order(db) -> list[int]:
    row = db.query(SystemConfig).filter_by(key=SCREEN_ORDER_KEY).first()
    if not row or not row.value:
        return []
    try:
        raw = json.loads(row.value)
        if not isinstance(raw, list):
            return []
        result: list[int] = []
        seen: set[int] = set()
        for item in raw:
            try:
                sid = int(item)
            except (TypeError, ValueError):
                continue
            if sid not in seen:
                seen.add(sid)
                result.append(sid)
        return result
    except Exception:
        return []


def save_screen_order(db, screen_ids: list[int]) -> list[int]:
    normalized: list[int] = []
    seen: set[int] = set()
    for item in screen_ids:
        try:
            sid = int(item)
        except (TypeError, ValueError):
            continue
        if sid not in seen:
            seen.add(sid)
            normalized.append(sid)
    row = db.query(SystemConfig).filter_by(key=SCREEN_ORDER_KEY).first()
    if row is None:
        row = SystemConfig(key=SCREEN_ORDER_KEY, value="")
        db.add(row)
    row.value = json.dumps(normalized, ensure_ascii=False)
    db.commit()
    return normalized


def _china_day(now: datetime | None = None) -> str:
    """Return the current calendar day in China time as an ISO date."""
    local_now = now or datetime.now(CHINA_TIMEZONE)
    if local_now.tzinfo is None:
        local_now = local_now.replace(tzinfo=CHINA_TIMEZONE)
    else:
        local_now = local_now.astimezone(CHINA_TIMEZONE)
    return local_now.date().isoformat()


def _read_api_usage(row, day: str) -> dict:
    """Normalise a stored counter; an older date is logically already zero."""
    stored = {}
    if row and row.value:
        try:
            stored = json.loads(row.value)
        except Exception:
            stored = {}
    if stored.get("date") != day:
        return {"date": day, "count": 0}
    try:
        count = max(0, int(stored.get("count", 0)))
    except (TypeError, ValueError):
        count = 0
    return {"date": day, "count": count}


def get_api_usage(db, now: datetime | None = None) -> dict:
    """Read today's Tencent OpenAPI call count without mutating old records."""
    day = _china_day(now)
    row = db.query(SystemConfig).filter_by(key=API_USAGE_KEY).first()
    return _read_api_usage(row, day)


def record_api_call(now: datetime | None = None) -> dict:
    """Persist one attempted Tencent OpenAPI request for the China business day.

    The API client counts before sending the request, so failed/network-error
    attempts are included just like Tencent's own request accounting.  The
    service runs with one backend worker; this lock also protects concurrent
    manual-sync and polling calls in that process.
    """
    day = _china_day(now)
    with _api_usage_lock:
        db = SessionLocal()
        try:
            row = db.query(SystemConfig).filter_by(key=API_USAGE_KEY).first()
            usage = _read_api_usage(row, day)
            usage["count"] += 1
            if row is None:
                row = SystemConfig(key=API_USAGE_KEY, value="")
                db.add(row)
            row.value = json.dumps(usage, ensure_ascii=False)
            db.commit()
            return usage
        except Exception:
            db.rollback()
            # Telemetry must never prevent the source data from being synced.
            return {"date": day, "count": 0}
        finally:
            db.close()
