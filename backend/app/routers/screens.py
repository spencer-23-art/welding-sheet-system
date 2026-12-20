"""多监控大屏管理路由（列表 / 创建空白大屏 / 重命名 / 删除）。"""
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.dependencies import (
    get_allowed_screen_ids,
    get_current_user,
    list_active_screen_docs,
    require_superadmin,
)
from app.models.document import Document
from app.models.rbac import User
from app.models.welding import WeldingRecord
from app.services import dashboard_service as ds
from app.services import tencent_config as tcfg

router = APIRouter(prefix="/api/screens", tags=["screens"])


class ScreenCreate(BaseModel):
    name: Optional[str] = Field(default=None, max_length=120)


class ScreenRename(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)


class ScreenOrderUpdate(BaseModel):
    screen_ids: list[int] = Field(..., min_length=1)


def _serialize_screen(db: Session, doc: Document) -> dict:
    cfg = tcfg.get_cfg(db, screen_id=doc.id)
    record_count = (
        db.query(func.count(WeldingRecord.id))
        .filter(WeldingRecord.document_id == doc.id)
        .scalar()
        or 0
    )
    book_id = cfg.get("book_id") or cfg.get("default_book_id") or ""
    sheet_title = cfg.get("sheet_title") or ""
    return {
        "id": doc.id,
        "name": doc.name,
        "sheet_title": sheet_title,
        "book_id": book_id,
        "has_token": bool(cfg.get("access_token")),
        "poll_enabled": bool(cfg.get("poll_enabled", False)),
        "record_count": int(record_count),
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
    }


@router.get("")
def list_screens(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    allowed = get_allowed_screen_ids(db, user)
    docs = [doc for doc in list_active_screen_docs(db) if doc.id in allowed]
    return [_serialize_screen(db, doc) for doc in docs]


@router.post("", status_code=status.HTTP_201_CREATED)
def create_screen(
    payload: ScreenCreate,
    user: User = Depends(require_superadmin),
    db: Session = Depends(get_db),
):
    name = (payload.name or "").strip()
    if not name:
        existing_names = {d.name for d in list_active_screen_docs(db)}
        idx = 1
        while f"空白大屏 {idx}" in existing_names:
            idx += 1
        name = f"空白大屏 {idx}"

    folder = (
        db.query(Document)
        .filter(Document.is_folder.is_(True), Document.is_deleted.is_(False))
        .order_by(Document.id.asc())
        .first()
    )
    doc = Document(
        name=name,
        doc_type="welding_db",
        is_folder=False,
        owner_id=user.id,
        parent_id=folder.id if folder else None,
        project_id=f"S{int(datetime.utcnow().timestamp())}",
    )
    db.add(doc)
    db.commit()
    db.refresh(doc)

    tcfg.save_cfg(
        db,
        {
            "poll_enabled": False,
            "poll_interval_minutes": 120,
            "sheet_title": doc.name,
        },
        screen_id=doc.id,
    )
    existing_order = tcfg.get_screen_order(db)
    if existing_order and doc.id not in existing_order:
        existing_order.append(doc.id)
        tcfg.save_screen_order(db, existing_order)
    return _serialize_screen(db, doc)


@router.put("/order")
def update_screen_order(
    payload: ScreenOrderUpdate,
    _: User = Depends(require_superadmin),
    db: Session = Depends(get_db),
):
    active_docs = list_active_screen_docs(db)
    active_ids = [doc.id for doc in active_docs]
    active_set = set(active_ids)

    normalized: list[int] = []
    seen: set[int] = set()
    for raw_id in payload.screen_ids:
        if raw_id in active_set and raw_id not in seen:
            seen.add(raw_id)
            normalized.append(raw_id)
    for sid in active_ids:
        if sid not in seen:
            seen.add(sid)
            normalized.append(sid)

    tcfg.save_screen_order(db, normalized)
    return [_serialize_screen(db, doc) for doc in list_active_screen_docs(db)]


@router.patch("/{screen_id}")
def rename_screen(
    screen_id: int,
    payload: ScreenRename,
    _: User = Depends(require_superadmin),
    db: Session = Depends(get_db),
):
    doc = db.get(Document, screen_id)
    if doc is None or doc.doc_type != "welding_db" or doc.is_deleted:
        raise HTTPException(status_code=404, detail="大屏不存在")

    old_name = doc.name
    new_name = payload.name.strip()
    if not new_name:
        raise HTTPException(status_code=400, detail="大屏名称不能为空")

    doc.name = new_name
    db.commit()
    db.refresh(doc)

    cfg = tcfg.get_cfg(db, screen_id=doc.id)
    book_id = cfg.get("book_id") or cfg.get("default_book_id") or ""
    if not book_id or cfg.get("sheet_title") == old_name:
        tcfg.update_cfg(db, {"sheet_title": new_name}, screen_id=doc.id)

    return _serialize_screen(db, doc)


@router.delete("/{screen_id}")
def delete_screen(
    screen_id: int,
    _: User = Depends(require_superadmin),
    db: Session = Depends(get_db),
):
    doc = db.get(Document, screen_id)
    if doc is None or doc.doc_type != "welding_db" or doc.is_deleted:
        raise HTTPException(status_code=404, detail="大屏不存在")

    db.query(WeldingRecord).filter(WeldingRecord.document_id == screen_id).delete(
        synchronize_session=False
    )
    doc.is_deleted = True
    doc.deleted_at = datetime.utcnow()

    # Clean deleted screen id from all users' allowed_screens lists
    users = db.query(User).all()
    for u in users:
        if isinstance(u.allowed_screens, list) and screen_id in [
            int(x) for x in u.allowed_screens if str(x).isdigit()
        ]:
            u.allowed_screens = [
                int(x)
                for x in u.allowed_screens
                if str(x).isdigit() and int(x) != screen_id
            ]

    db.commit()
    tcfg.delete_screen_config(db, screen_id)
    existing_order = tcfg.get_screen_order(db)
    if screen_id in existing_order:
        tcfg.save_screen_order(db, [sid for sid in existing_order if sid != screen_id])
    ds.notify_changed({"document_id": screen_id, "pipelines_changed": True})
    return {"ok": True, "deleted_id": screen_id}
