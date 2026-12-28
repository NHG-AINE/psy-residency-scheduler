import json
import os
import zlib
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from urllib.parse import quote
from fastapi.responses import JSONResponse, Response
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field
from typing import Annotated, Literal
from threading import Event
from time import monotonic
from uuid import uuid4
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.middleware.gzip import GZipMiddleware

if __package__:
    from . import auth
    from .workbook_export import export_workbook
    from .workbook_rollover import prepare_next_workbook
    from .scheduler import DEFAULT_SOLVE_SECONDS, SOLVER_WORKERS, DraftCancelled, DraftSearch, draft_progress, draft_schedule
    from .draft_edits import DraftWarningBaselineRequired, validate_draft_change
    from .manual_schedule import review_manual_change
    from .requirement_ledger import build_requirement_ledger, recorded_completion_months
    from .history_review import ReviewStore, evaluate_review
    from .workbook_import import MAX_UPLOAD_BYTES, WorkbookError, parse_workbook, prepare_year
else:
    import auth
    from workbook_export import export_workbook
    from workbook_rollover import prepare_next_workbook
    from scheduler import DEFAULT_SOLVE_SECONDS, SOLVER_WORKERS, DraftCancelled, DraftSearch, draft_progress, draft_schedule
    from draft_edits import DraftWarningBaselineRequired, validate_draft_change
    from manual_schedule import review_manual_change
    from requirement_ledger import build_requirement_ledger, recorded_completion_months
    from history_review import ReviewStore, evaluate_review
    from workbook_import import MAX_UPLOAD_BYTES, WorkbookError, parse_workbook, prepare_year

MAX_JSON_BYTES = 32 * 1024 * 1024


def decode_workbook_json(content: bytes) -> bytes:
    decoder = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)
    try:
        body = decoder.decompress(content, MAX_JSON_BYTES + 1)
    except zlib.error as exc:
        raise HTTPException(400, "Invalid gzip workbook data.") from exc
    if len(body) > MAX_JSON_BYTES:
        raise HTTPException(413, "Workbook data is too large after decompression. Try a smaller workbook.")
    if not decoder.eof or decoder.unused_data:
        raise HTTPException(400, "Invalid gzip workbook data.")
    return body


class GzipJsonRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            if request.headers.get("content-encoding", "").lower() == "gzip" and (
                request.headers.get("content-type", "").partition(";")[0].strip().lower() == "application/json"
            ):
                # Replace the cached body before FastAPI parses JSON and validates the request model.
                request._body = await run_in_threadpool(decode_workbook_json, await request.body())
            return await handler(request)

        return handle


app = FastAPI(title="PSY Residency Scheduler API")
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=3)
app.middleware("http")(auth.protect)
app.include_router(auth.router)
app.router.route_class = GzipJsonRoute


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/import")
async def import_workbook(file: UploadFile = File(...), target_year: int | None = Form(None)) -> dict:
    try:
        if not file.filename or not file.filename.lower().endswith(".xlsx"):
            raise HTTPException(400, "Choose an .xlsx workbook")
        content = await file.read(MAX_UPLOAD_BYTES + 1)
        if len(content) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "Workbook exceeds the 10 MB upload limit")
        try:
            return await run_in_threadpool(parse_workbook, content, target_year)
        except WorkbookError as exc:
            raise HTTPException(400, str(exc)) from exc
    finally:
        await file.close()


class HistoryReviewRequest(BaseModel):
    workbook: dict
    store: ReviewStore
    scope: Literal["history", "schedule", "timetable"] = "history"


class PrepareYearRequest(BaseModel):
    target_year: int
    annual_sheets: list[dict]
    requests: list[dict]
    postings: dict
    store: ReviewStore


def evaluate_schedule(workbook, store):
    labels = evaluate_review(workbook, store, "schedule")
    completed = recorded_completion_months(workbook, store)
    if completed:
        labels["completed_months"] = completed
    return labels


def prepare_year_with_labels(request: PrepareYearRequest):
    workbook = prepare_year(request.annual_sheets, request.requests, request.postings, request.target_year)
    return JSONResponse({"workbook": workbook, "labels": evaluate_schedule(workbook, request.store)})


@app.post("/api/prepare-year")
async def prepare_planning_year(request: PrepareYearRequest):
    try:
        return await run_in_threadpool(prepare_year_with_labels, request)
    except WorkbookError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (KeyError, IndexError, TypeError, ValueError, AttributeError) as exc:
        raise HTTPException(422, "The workbook data is incomplete. Import the workbook again.") from exc


@app.post("/api/history-review")
async def history_review(request: HistoryReviewRequest):
    try:
        evaluate = evaluate_schedule if request.scope in ("schedule", "timetable") else evaluate_review
        return await run_in_threadpool(evaluate, request.workbook, request.store)
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise HTTPException(422, "The workbook review data is incomplete. Import the workbook again.") from exc


class RequirementLedgerRequest(BaseModel):
    workbook: dict
    store: ReviewStore


@app.post("/api/requirement-ledger")
async def requirement_ledger(request: RequirementLedgerRequest):
    try:
        return await run_in_threadpool(build_requirement_ledger, request.workbook, request.store)
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        raise HTTPException(422, "The workbook or planning period is incomplete. Import the workbook again for the selected planning year.") from exc


# ponytail: process-local operations; shared storage is needed if multiple backend workers are deployed.
DRAFT_REGISTRATION_TTL_SECONDS = 180
_draft_operations = {}
_process_id = uuid4().hex[:12]


def _cpu_quota():
    try:
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()
        return "unlimited" if quota == "max" else int(quota) / int(period)
    except (OSError, ValueError, ZeroDivisionError):
        return None


def _draft_id(token):
    return sha256(token.encode()).hexdigest()[:12]


def _log_draft(draft_id, event, **fields):
    try:
        print(json.dumps({"event": "draft_perf", "run": draft_id, "process": _process_id,
                          "action": event, **fields}), flush=True)
    except (OSError, ValueError):
        pass  # A closed log stream must not interrupt a solve.


@lru_cache(maxsize=256)
def _log_status(draft_id, found):
    # Record each process's first hit/miss, not every half-second poll.
    _log_draft(draft_id, "status", found=found)


@app.post("/api/draft/start")
async def start_draft():
    now = monotonic()
    for token, operation in list(_draft_operations.items()):
        if not operation["running"] and now - operation["created"] > DRAFT_REGISTRATION_TTL_SECONDS:
            del _draft_operations[token]
    token = uuid4().hex
    _draft_operations[token] = {"cancel": Event(), "search": DraftSearch(), "running": False, "created": now}
    _log_draft(_draft_id(token), "registered")
    return {"token": token}


@app.get("/api/draft/{token}/status")
async def draft_status(token: str):
    operation = _draft_operations.get(token)
    _log_status(_draft_id(token), operation is not None)
    search = operation["search"] if operation and not operation["cancel"].is_set() else None
    status = {"ready": bool(search and search.ready.is_set())}
    if search and (priority := search.priority):
        status.update(priority=priority, has_requests=search.has_requests)
    return JSONResponse(status, headers={"Cache-Control": "no-store"})


@app.post("/api/draft/{token}/finish")
async def finish_draft(token: str):
    operation = _draft_operations.get(token)
    accepted = False
    if operation and not operation["cancel"].is_set():
        if not operation["search"].ready.is_set():
            _log_draft(_draft_id(token), "finish", found=True, accepted=False)
            raise HTTPException(409, "A feasible draft is not available yet.")
        operation["search"].finish.set()
        accepted = True
    _log_draft(_draft_id(token), "finish", found=operation is not None, accepted=accepted)
    # An operation that already returned has no remaining search to stop.
    return Response(status_code=204)


@app.delete("/api/draft/{token}")
async def cancel_draft(token: str):
    operation = _draft_operations.get(token)
    _log_draft(_draft_id(token), "cancel", found=operation is not None)
    if operation:
        operation["cancel"].set()
        if not operation["running"]:
            del _draft_operations[token]
    return {"cancelled": True}


class DraftRequest(RequirementLedgerRequest):
    max_seconds: int = Field(default=DEFAULT_SOLVE_SECONDS, strict=True, ge=1, le=600)


class DraftBlockChange(BaseModel):
    resident: dict
    start: str = Field(pattern=r"^\d{4}-\d{2}$")


class ManualRange(DraftBlockChange):
    through: str = Field(pattern=r"^\d{4}-\d{2}$")
    action: Literal["posting", "custom", "loa", "clear", "restore", "swap"]
    other_start: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}$")
    other_through: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}$")
    side: Literal["before", "after"] | None = None
    offering: dict | None = None
    custom: str | None = Field(default=None, max_length=255)
    clear_months: list[str] | None = Field(default=None, max_length=12)


class ManualScheduleRequest(RequirementLedgerRequest):
    draft: dict | None = None
    change: ManualRange | None = None


@app.post("/api/schedule/review-change")
async def review_schedule_change(request: ManualScheduleRequest):
    try:
        return await run_in_threadpool(review_manual_change, request.workbook, request.store, request.draft,
                                       request.change.model_dump() if request.change else None)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        raise HTTPException(422, "The schedule inputs could not be reviewed. Reload the workbook and retry.") from exc


class DraftEdit(DraftBlockChange):
    kind: Literal["edit"]
    posting: str = Field(min_length=1)
    institution: str = Field(min_length=1)
    offering: dict | None = None


class DraftLeave(DraftBlockChange):
    kind: Literal["loa", "restore"]
    from_month: str = Field(pattern=r"^\d{4}-\d{2}$")
    through: str = Field(pattern=r"^\d{4}-\d{2}$")


class DraftSwap(DraftBlockChange):
    kind: Literal["swap"]
    destination: str = Field(pattern=r"^\d{4}-\d{2}$")


class DraftInsert(DraftBlockChange):
    kind: Literal["insert"]
    destination: str = Field(pattern=r"^\d{4}-\d{2}$")
    side: Literal["before", "after"]


class DraftChangeRequest(RequirementLedgerRequest):
    draft: dict
    change: Annotated[DraftEdit | DraftLeave | DraftSwap | DraftInsert, Field(discriminator="kind")]
    baseline_residents: list[dict] | None = None


@app.post("/api/draft/validate-change")
async def validate_change(request: DraftChangeRequest):
    try:
        if request.workbook["target_year"] != max(item["year"] for item in request.workbook["available_years"]):
            raise ValueError("Edit postings in the latest planning year of this workbook.")
        return await run_in_threadpool(validate_draft_change, request.workbook, request.store, request.draft,
                                       request.change.model_dump(), request.baseline_residents)
    except DraftWarningBaselineRequired as exc:
        raise HTTPException(422, {"code": "draft_warning_baseline_required", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        raise HTTPException(422, "The draft inputs are incomplete. Generate a new draft and retry.") from exc


@app.post("/api/draft")
async def generate_draft(request: DraftRequest, token: str | None = None):
    started = monotonic()
    draft_id = _draft_id(token or uuid4().hex)
    active_stage = None

    def report(event, **fields):
        nonlocal active_stage
        now = monotonic()
        if event == "stage_start":
            active_stage = (fields["stage"], now)
        elif event == "stage_end":
            active_stage = None
        _log_draft(draft_id, event, elapsed_s=round(now - started, 3), **fields)

    operation = _draft_operations.get(token) if token else None
    if token and (not operation or operation["running"]):
        report("rejected", reason="running" if operation else "missing")
        raise HTTPException(409, "Draft operation is no longer available.")
    if operation:
        operation["running"] = True
    report("generate", budget_s=request.max_seconds, workers=SOLVER_WORKERS or "auto", timing_scope="handler",
           visible_cpus=os.cpu_count(), cpu_quota=_cpu_quota())
    context = draft_progress.set(report)
    outcome = "error"
    solve_s = None
    try:
        latest_year = max(item["year"] for item in request.workbook["available_years"])
        if request.workbook["target_year"] != latest_year:
            raise HTTPException(422, "Draft generation is available only for the latest planning year in this workbook.")
        if operation:
            result = await run_in_threadpool(draft_schedule, request.workbook, request.store, max_seconds=request.max_seconds,
                                             cancel=operation["cancel"], search=operation["search"])
            if operation["cancel"].is_set():
                raise DraftCancelled()
        else:
            result = await run_in_threadpool(draft_schedule, request.workbook, request.store, max_seconds=request.max_seconds)
        outcome = result["status"]
        solve_s = result.get("wall_time_seconds")
        return result
    except DraftCancelled as exc:
        outcome = "cancelled"
        raise HTTPException(409, "Draft generation cancelled.") from exc
    except (KeyError, IndexError, TypeError, ValueError, AttributeError) as exc:
        raise HTTPException(422, "The draft inputs are incomplete. Re-import the workbook and review saved decisions.") from exc
    finally:
        draft_progress.reset(context)
        if token:
            _draft_operations.pop(token, None)
        if active_stage:
            stage, since = active_stage
            report("stage_end", stage=stage, status=outcome, stage_s=round(monotonic() - since, 3))
        report("complete", outcome=outcome, solve_s=solve_s)


class ExportRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def handle(request: Request):
            content_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
            if content_type == "multipart/form-data":
                try:
                    # FastAPI validates the fields and closes uploads from the cached form.
                    await request.form(max_part_size=2 * 1024 * 1024)
                except StarletteHTTPException:
                    raise
                except Exception as exc:
                    raise HTTPException(400, "There was an error parsing the body") from exc
            return await handler(request)

        return handle


async def export_current(originalFile: UploadFile = File(...), target_year: int = Form(...),
                         breakdown: str = Form(...), draft: str | None = Form(None), remarks: str | None = Form(None),
                         row_filter: str | None = Form(None), corrections: str | None = Form(None)):
    try:
        if not originalFile.filename or not originalFile.filename.lower().endswith(".xlsx"):
            raise HTTPException(400, "Choose an .xlsx workbook")
        content = await originalFile.read(MAX_UPLOAD_BYTES + 1)
        if len(content) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "Workbook exceeds the 10 MB upload limit")
        try:
            data = json.loads(draft) if draft else None
            snapshot = json.loads(breakdown)
            if not isinstance(snapshot, dict):
                raise ValueError('Invalid monthly breakdown')
            output, retained = await run_in_threadpool(
                export_workbook, content, target_year, data, snapshot, remarks=json.loads(remarks) if remarks else None,
                row_filter=json.loads(row_filter) if row_filter else None, corrections=json.loads(corrections) if corrections else None)
        except (WorkbookError, KeyError, TypeError, ValueError, AttributeError, IndexError) as exc:
            raise HTTPException(422, str(exc) if isinstance(exc, WorkbookError) else "The current workbook export data is incomplete. Retry exporting the current workbook.") from exc
        basename = originalFile.filename.replace("\\", "/").split("/")[-1][:-5]
        filename = f"{basename} - {'Draft' if data else 'Current'} {target_year}-{target_year + 1}.xlsx"
        return Response(output, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(filename),
                                 "X-Export-Retained-Residents": json.dumps(retained, ensure_ascii=True)})
    finally:
        await originalFile.close()


app.router.add_api_route("/api/export", export_current, methods=["POST"], route_class_override=ExportRoute)


async def export_next_year(originalFile: UploadFile = File(...), target_year: int = Form(...), store: str = Form(...), draft: str | None = Form(None), remarks: str | None = Form(None), corrections: str | None = Form(None)):
    try:
        if not originalFile.filename or not originalFile.filename.lower().endswith(".xlsx"):
            raise HTTPException(400, "Choose an .xlsx workbook")
        content = await originalFile.read(MAX_UPLOAD_BYTES + 1)
        if len(content) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "Workbook exceeds the 10 MB upload limit")
        try:
            reviews = ReviewStore.model_validate_json(store)
            data = json.loads(draft) if draft is not None else None
            output, target_year, warnings = await run_in_threadpool(prepare_next_workbook, content, reviews, data, target_year=target_year, remarks=json.loads(remarks) if remarks else None,
                                                                corrections=json.loads(corrections) if corrections else None)
        except (WorkbookError, KeyError, TypeError, ValueError, AttributeError, IndexError) as exc:
            raise HTTPException(422, str(exc) if isinstance(exc, WorkbookError) else "The workbook could not be prepared. Check the workbook and saved review data, then retry.") from exc
        basename = originalFile.filename.replace("\\", "/").split("/")[-1][:-5]
        filename = f"{basename} - Prepared {target_year}-{target_year + 1}.xlsx"
        return Response(output, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(filename),
                                 "X-Preparation-Review": json.dumps(warnings, separators=(",", ":"))})
    finally:
        await originalFile.close()


app.router.add_api_route("/api/export/prepare-next-year", export_next_year, methods=["POST"], route_class_override=ExportRoute)
