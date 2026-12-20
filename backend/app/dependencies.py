"""Authentication and permission dependencies."""
from typing import Optional

from fastapi import Depends, HTTPException, Query, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.security import decode_token
from app.models.document import Document
from app.models.rbac import User

bearer_scheme = HTTPBearer(auto_error=False)


def get_user_from_token(db: Session, token: str) -> User:
    try:
        payload = decode_token(token)
        if payload.get("type") != "access":
            raise HTTPException(status_code=401, detail="令牌类型错误")
        user_id = int(payload["sub"])
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="无效或过期的令牌",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=401, detail="用户不存在")
    if not user.is_active:
        raise HTTPException(status_code=403, detail="账号已被停用")
    return user


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: Session = Depends(get_db),
) -> User:
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="未提供认证令牌",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return get_user_from_token(db, credentials.credentials)


def get_current_user_or_query_token(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    token: Optional[str] = Query(None),
    db: Session = Depends(get_db),
) -> User:
    raw = credentials.credentials if credentials and credentials.credentials else (token or "").strip()
    if not raw:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="未提供认证令牌",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return get_user_from_token(db, raw)


def is_superadmin(user: User) -> bool:
    return user.username == settings.SUPERADMIN_USERNAME or any(
        role.name == "superadmin" for role in user.roles
    )


def require_superadmin(user: User = Depends(get_current_user)) -> User:
    if not is_superadmin(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="仅超级管理员可执行此操作",
        )
    return user


def user_permission_names(user: User) -> set[str]:
    return {permission.name for role in user.roles for permission in role.permissions}


def require_permissions(*codenames: str):
    """Require the current user to own every supplied permission."""

    def checker(user: User = Depends(get_current_user)) -> User:
        missing = [name for name in codenames if name not in user_permission_names(user)]
        if missing:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"缺少权限: {', '.join(missing)}",
            )
        return user

    return checker


def list_active_screen_docs(db: Session) -> list[Document]:
    from app.services import tencent_config as tcfg

    docs = (
        db.query(Document)
        .filter(Document.doc_type == "welding_db", Document.is_deleted.is_(False))
        .order_by(Document.id.asc())
        .all()
    )
    order = tcfg.get_screen_order(db)
    if not order:
        return docs
    rank = {sid: idx for idx, sid in enumerate(order)}
    return sorted(docs, key=lambda doc: (rank.get(doc.id, len(rank)), doc.id))


def get_allowed_screen_ids(db: Session, user: User) -> set[int]:
    active_ids = {doc.id for doc in list_active_screen_docs(db)}
    if is_superadmin(user):
        return active_ids
    raw = user.allowed_screens or []
    user_ids: set[int] = set()
    for item in raw:
        try:
            user_ids.add(int(item))
        except (TypeError, ValueError):
            continue
    return user_ids & active_ids


def resolve_authorized_screen_id(
    db: Session, user: User, sheet_id: Optional[int]
) -> Optional[int]:
    allowed = get_allowed_screen_ids(db, user)
    if sheet_id is not None:
        if sheet_id not in allowed:
            if is_superadmin(user):
                raise HTTPException(status_code=404, detail="大屏不存在")
            raise HTTPException(status_code=403, detail="无权访问该大屏")
        return sheet_id
    if allowed:
        for doc in list_active_screen_docs(db):
            if doc.id in allowed:
                return doc.id
        return min(allowed)
    if is_superadmin(user):
        return None
    raise HTTPException(status_code=403, detail="暂无已分配的大屏访问权限，请联系管理员")
