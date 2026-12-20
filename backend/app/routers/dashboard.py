"""大屏统计 API + WebSocket 实时推送（公开，无需鉴权）。

端点与大屏（keshi/frontend）契约一致：
  GET /api/dashboard          首页 KPI
  GET /api/pipelines          管线排行
  GET /api/pipeline/{no}      单条管线详情
  GET /api/ndt/ng             探伤不合格清单
  GET /api/latest/welding     最新焊接记录
  GET /api/latest/ndt         最新探伤记录
  WS  /ws/dashboard           数据变动时推送 {type:'data_updated', data:{...}}
"""
import asyncio
from datetime import date
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import Response
from app.core.database import SessionLocal
from app.dependencies import (
    get_current_user_or_query_token,
    get_user_from_token,
    resolve_authorized_screen_id,
)
from app.models.rbac import User
from app.schemas.dashboard import (
    DashboardKpi,
    LatestNdtRecord,
    LatestWeldingRecord,
    NdtFailedJoint,
    PipelineDetail,
    PipelineStats,
)
from app.services import dashboard_service as ds

router = APIRouter(prefix="/api", tags=["dashboard"])

# ---- WebSocket 连接管理（按 sheet_id 分桶：ws -> 其订阅的表）----
_active: dict = {}  # WebSocket -> Optional[int] sheet_id
_loop = None


class ConnectionManager:
    def __init__(self) -> None:
        self.active: dict = _active
        self.revision = 0

    async def connect(self, ws: WebSocket, sheet_id: Optional[int]) -> None:
        await ws.accept()
        self.active[ws] = sheet_id

    def disconnect(self, ws: WebSocket) -> None:
        self.active.pop(ws, None)

    async def broadcast(self, change: Optional[dict] = None) -> None:
        """按每个连接订阅的 sheet_id 分别计算快照并推送（无 sheet_id 推送全量）。"""
        if not self.active:
            return
        self.revision += 1
        change = change or {}
        changed_document_id = change.get("document_id")
        changed_pipelines = change.get("changed_pipelines") or []
        with SessionLocal() as db:
            for ws, sid in list(self.active.items()):
                # A document-specific import cannot affect another document's
                # subscribed dashboard, so avoid an unnecessary render there.
                if sid is not None and changed_document_id is not None and sid != changed_document_id:
                    continue
                try:
                    payload = ds.get_dashboard_payload(db, sid)
                    await ws.send_json({
                        "type": "data_updated",
                        "revision": self.revision,
                        "changed_pipelines": changed_pipelines,
                        "pipelines_changed": bool(change.get("pipelines_changed", True)),
                        "data": payload,
                    })
                except Exception:
                    self.active.pop(ws, None)


manager = ConnectionManager()


def _broadcast_snapshot(change: Optional[dict] = None) -> None:
    """由数据变动回调触发：在事件循环中向所有连接推送最新数据。"""
    if not _active:
        return
    coro = manager.broadcast(change)
    if _loop is not None:
        asyncio.run_coroutine_threadsafe(coro, _loop)


# 注册到 DashboardService：写入焊接数据后自动广播
ds.register_change_callback(_broadcast_snapshot)


def _effective_sid(db, user: User, sheet_id: Optional[int]) -> int:
    resolved = resolve_authorized_screen_id(db, user, sheet_id)
    return resolved if resolved is not None else -1


@router.get("/dashboard", response_model=DashboardKpi)
def get_dashboard(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_kpi(db, sid)


@router.get("/pipelines", response_model=list[PipelineStats])
def get_pipelines(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_pipelines(db, sid)


@router.get("/pipelines/export")
@router.get("/export/pipelines")
def export_pipelines(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    only_required: bool = Query(True, description="是否默认仅在首表导出需探伤管线（应探>0）"),
    format: str = Query("xlsx", description="导出格式：xlsx 或 csv"),
    user: User = Depends(get_current_user_or_query_token),
):
    today_str = date.today().isoformat()
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        if format.lower() == "csv":
            content = ds.export_pipelines_csv(db, sheet_id=sid, only_required=only_required)
            filename = f"pipeline_monitor_{today_str}.csv"
            return Response(
                content=content,
                media_type="text/csv; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        content = ds.export_pipelines_xlsx(db, sheet_id=sid, only_required=only_required)
        filename = f"pipeline_monitor_{today_str}.xlsx"
        return Response(
            content=content,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )


@router.get("/pipeline/{pipeline_no}", response_model=PipelineDetail)
def get_pipeline_detail(
    pipeline_no: str,
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则在单表内查找管线"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        detail = ds.get_pipeline_detail(db, pipeline_no, sid)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"管线 {pipeline_no} 不存在")
    return detail


@router.get("/ndt/ng", response_model=list[NdtFailedJoint])
def get_ndt_ng(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_ndt_ng(db, sid)


@router.get("/latest/welding", response_model=list[LatestWeldingRecord])
def get_latest_welding(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_latest_welding(db, sid)


@router.get("/latest/ndt", response_model=list[LatestNdtRecord])
def get_latest_ndt(
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅统计该表"),
    user: User = Depends(get_current_user_or_query_token),
):
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_latest_ndt(db, sid)


async def ws_dashboard_handler(
    ws: WebSocket,
    sheet_id: Optional[int] = Query(None, description="指定大屏(document_id)则仅推送该表数据"),
    token: Optional[str] = Query(None, description="访问令牌"),
):
    """WebSocket 实时推送（需携带有效访问令牌）。"""
    global _loop
    if not token:
        await ws.close(code=4401)
        return
    with SessionLocal() as db:
        try:
            user = get_user_from_token(db, token)
        except HTTPException:
            await ws.close(code=4401)
            return
        try:
            sid = _effective_sid(db, user, sheet_id)
        except HTTPException:
            await ws.close(code=4403)
            return
        payload = ds.get_dashboard_payload(db, sid)

    await manager.connect(ws, sid)
    _loop = asyncio.get_event_loop()
    try:
        await ws.send_json({
            "type": "data_updated",
            "revision": manager.revision,
            "changed_pipelines": ["*"],
            "pipelines_changed": True,
            "data": payload,
        })
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        manager.disconnect(ws)
    except Exception:
        manager.disconnect(ws)


@router.get("/quality-analysis")
def get_quality_analysis(
    sheet_id: Optional[int] = Query(None),
    user: User = Depends(get_current_user_or_query_token),
):
    """First-pass welder, pipeline, repair and audit aggregates for the big screen."""
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_quality_analysis(db, sid)


@router.get("/heat-treatment-analysis")
def get_heat_treatment_analysis(
    sheet_id: Optional[int] = Query(None),
    user: User = Depends(get_current_user_or_query_token),
):
    """AK/AL heat-treatment status aggregated by pipeline number."""
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_heat_treatment_analysis(db, sid)


@router.get("/pipeline-quality-daily")
def get_pipeline_quality_daily(
    weld_date: Optional[date] = Query(None, description="R 列焊接日期，YYYY-MM-DD"),
    ndt_date: Optional[date] = Query(None, description="V 列探伤日期，YYYY-MM-DD"),
    sheet_id: Optional[int] = Query(None),
    user: User = Depends(get_current_user_or_query_token),
):
    """Daily pipeline completion detail and a 14-day trend for the quality page."""
    with SessionLocal() as db:
        sid = _effective_sid(db, user, sheet_id)
        return ds.get_daily_pipeline_activity(db, weld_date, ndt_date, sid)
