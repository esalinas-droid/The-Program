"""
routers/documents.py — Document upload + parse pipeline (Prompt 7A) and
LLM plan extraction (Prompt 7B).

Endpoints:
  POST   /api/documents/upload
  GET    /api/documents
  GET    /api/documents/{doc_id}
  GET    /api/documents/{doc_id}/file                   (stream original, Range-aware)
  POST   /api/documents/{doc_id}/reparse
  DELETE /api/documents/{doc_id}
  POST   /api/documents/{doc_id}/build-plan            (7B — LLM extraction)
  POST   /api/documents/{doc_id}/activate-extracted-plan (7B — commit plan)

Video uploads (form-example clips) are accepted too: no text parse runs,
the filename becomes the display name, and the file is matched to an
exercise from the library when the name allows it (documentType
"form_video", fields displayName / matchedExercise).

File storage: /app/storage/user_documents/{userId}/{docId}.{ext}
Parse: background task via FastAPI BackgroundTasks
Poll: frontend polls GET /api/documents/{id} every 2s while pending/parsing
"""

import logging
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from bson import ObjectId
from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from middleware import get_current_user
from document_parser import (
    SUPPORTED_MIME_TYPES,
    MAX_FILE_BYTES,
    check_parse_capabilities,
    parse_document,
)

logger = logging.getLogger(__name__)
documents_router = APIRouter()

STORAGE_BASE = Path("/app/storage/user_documents")


# ── Helpers ──────────────────────────────────────────────────────────────────

def _doc_dir(user_id: str) -> Path:
    p = STORAGE_BASE / user_id
    p.mkdir(parents=True, exist_ok=True)
    return p


def _serialize(doc: dict) -> dict:
    doc = {k: v for k, v in doc.items() if k != "_id"}
    for f in ("uploadedAt", "parsedAt"):
        if hasattr(doc.get(f), "isoformat"):
            doc[f] = doc[f].isoformat()
    return doc


# ── Form-example videos ──────────────────────────────────────────────────────
# Videos skip the text-parse pipeline entirely: the filename is the content.

VIDEO_MIME_TYPES: dict[str, str] = {
    "video/mp4":        "mp4",
    "video/quicktime":  "mov",   # iPhone camera roll
    "video/webm":       "webm",
    "video/x-m4v":      "m4v",
    "video/3gpp":       "3gp",
}
MAX_VIDEO_BYTES = 100 * 1024 * 1024   # 100 MB — phone clips are far bigger than PDFs

_MIME_BY_EXT = {ext: mime for mime, ext in {**SUPPORTED_MIME_TYPES, **VIDEO_MIME_TYPES}.items()}


def _display_name_from_filename(filename: str) -> str:
    """'ssb_box-squat.form.MOV' → 'Ssb Box Squat Form' (always non-empty)."""
    stem = Path(filename or "").stem or "Form video"
    words = [w for w in "".join(c if c.isalnum() else " " for c in stem).split() if w]
    return " ".join(w.capitalize() if not w.isdigit() else w for w in words) or "Form video"


def _match_exercise(filename: str) -> Optional[str]:
    """Best-effort match of an upload's filename to a library exercise name.

    Every word of the exercise's name (or of a known alias) must appear in the
    filename; the match with the most words wins, so 'ssb box squat form.mp4'
    picks 'SSB Box Squat' over any shorter candidate. Returns the canonical
    exercise name, or None — the caller then falls back to the display name.
    """
    tokens = set(
        w for w in "".join(c if c.isalnum() else " " for c in (filename or "").lower()).split() if w
    )
    if not tokens:
        return None

    candidates: list[tuple[str, str]] = []   # (match-against, canonical-name)
    try:
        from services.exercise_library import EXERCISE_DB
        for ex in EXERCISE_DB.values():
            candidates.append((ex["name"], ex["name"]))
    except Exception:
        pass
    try:
        from server import EXERCISE_NAME_MIGRATION_MAP
        for alias, canonical in EXERCISE_NAME_MIGRATION_MAP.items():
            candidates.append((alias, canonical))
    except Exception:
        pass

    best: tuple[int, str] | None = None
    for match_name, canonical in candidates:
        words = [w for w in "".join(c if c.isalnum() else " " for c in match_name.lower()).split() if w]
        if words and all(w in tokens for w in words):
            if best is None or len(words) > best[0]:
                best = (len(words), canonical)
    return best[1] if best else None


# ── Background parse task ───────────────────────────────────────────────────────────

async def _run_parse(db, doc_id: str, file_path: str, content_type: str) -> None:
    """Run the parse pipeline and update the user_documents record."""
    # Mark as parsing
    await db.user_documents.update_one(
        {"documentId": doc_id},
        {"$set": {"parseStatus": "parsing"}},
    )
    try:
        parsed_text, page_count = parse_document(file_path, content_type)
        now = datetime.now(timezone.utc)
        await db.user_documents.update_one(
            {"documentId": doc_id},
            {"$set": {
                "parsedText":   parsed_text,
                "parseStatus":  "complete",
                "parsedAt":     now,
                "pageCount":    page_count,
                "parseError":   None,
            }},
        )
        logger.info("[DOC PARSE] doc=%s complete, %d chars, %d pages", doc_id, len(parsed_text), page_count)
        # Kick off RAG embedding in the same background task (fire-and-forget errors)
        await _embed_doc_for_rag(db, doc_id)
    except Exception as exc:
        err_msg = str(exc)[:500]
        logger.error("[DOC PARSE] doc=%s failed: %s", doc_id, err_msg)
        await db.user_documents.update_one(
            {"documentId": doc_id},
            {"$set": {"parseStatus": "failed", "parseError": err_msg}},
        )


def _chunk_text(text: str, chunk_size: int = 1800, overlap: int = 200) -> list:
    """
    Paragraph-aware chunker.
    chunk_size ≈ 1800 chars ≈ 500 tokens.  overlap ≈ 200 chars ≈ 50 tokens.
    """
    paragraphs = [p.strip() for p in text.split("\n") if p.strip()]
    chunks: list = []
    current: list = []
    current_len = 0

    for para in paragraphs:
        plen = len(para)
        if current_len + plen > chunk_size and current:
            joined = " ".join(current)
            chunks.append(joined)
            # carry the last `overlap` chars into the next chunk
            tail = joined[-overlap:]
            current = [tail] if tail else []
            current_len = len(tail)
        current.append(para)
        current_len += plen + 1

    if current:
        chunks.append(" ".join(current))

    return [c for c in chunks if len(c) > 50]


async def _embed_doc_for_rag(db, doc_id: str) -> None:
    """
    Chunk + embed + store a parsed document in MongoDB user_document_chunks.
    Called after _run_parse succeeds.  Errors are logged but never re-raised
    so a RAG failure never blocks the normal upload flow.
    """
    try:
        from server import _openai_client  # local import — avoids circular dep
        if not _openai_client:
            logger.warning("[DOC RAG] OpenAI client not available — skipping embedding")
            return

        doc = await db.user_documents.find_one({"documentId": doc_id})
        if not doc or not doc.get("parsedText"):
            logger.warning("[DOC RAG] doc=%s not found or no parsedText", doc_id)
            return

        parsed_text = doc["parsedText"]
        user_id     = doc["userId"]
        filename    = doc.get("filename", "uploaded program")
        source_lbl  = f"Uploaded program: {filename}"

        # Delete any stale chunks from a previous upload/reparse of this doc
        await db.user_document_chunks.delete_many({"documentId": doc_id})

        chunks = _chunk_text(parsed_text)
        if not chunks:
            logger.warning("[DOC RAG] doc=%s produced 0 chunks", doc_id)
            return

        # Batch-embed all chunks in one API call
        resp = await _openai_client.embeddings.create(
            model="text-embedding-3-small",
            input=chunks,
            dimensions=512,
        )
        embeddings = [item.embedding for item in resp.data]

        now = datetime.now(timezone.utc)
        records = [
            {
                "userId":       user_id,
                "documentId":   doc_id,
                "content":      chunk,
                "chunkIndex":   i,
                "source":       source_lbl,
                "embedding":    emb,
                "createdAt":    now,
            }
            for i, (chunk, emb) in enumerate(zip(chunks, embeddings))
        ]
        await db.user_document_chunks.insert_many(records)
        logger.info("[DOC RAG] Embedded %d chunks for doc=%s user=%s", len(records), doc_id, user_id)

    except Exception as _rag_err:
        logger.error("[DOC RAG] Embedding failed for doc=%s: %s", doc_id, _rag_err)


# ── Endpoints ──────────────────────────────────────────────────────────────────

def _inject_db(db):
    """Decorator-free DB injection: documents_router endpoints call this at module level."""
    pass  # DB is accessed via the app state — see setup in server.py


@documents_router.post("/documents/upload")
async def upload_document(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    userId: str = Depends(get_current_user),
):
    """Upload a file, create the DB record, and kick off background parsing."""
    from server import db  # import here to avoid circular at module load

    # ─ Validate MIME type ──────────────────────────────────────────────────
    content_type = (file.content_type or "").split(";")[0].strip().lower()
    # Phone pickers and share sheets routinely label real documents with a
    # generic MIME — Android reports xlsx as application/octet-stream, and the
    # app itself falls back to it when the picker returns none. The parser can
    # already dispatch on the file extension, so recover the canonical MIME
    # from the filename instead of 415-ing; genuinely unknown files still 415.
    if content_type in ("application/octet-stream", "binary/octet-stream",
                        "application/x-binary", ""):
        _ext = Path(file.filename or "").suffix.lstrip(".").lower()
        _mapped = _MIME_BY_EXT.get(_ext)
        if _mapped:
            logger.info(f"upload: generic MIME '{content_type}' + .{_ext} → {_mapped}")
            content_type = _mapped
    is_video = content_type in VIDEO_MIME_TYPES
    if not is_video and content_type not in SUPPORTED_MIME_TYPES:
        raise HTTPException(
            status_code=415,
            detail=f"Unsupported file type '{content_type}'. Supported: PDF, JPG, PNG, DOCX, TXT, CSV, XLSX, and videos (MP4, MOV, WEBM).",
        )

    # ─ Check parse deps are available (videos skip the parse pipeline) ─────
    if not is_video:
        caps = check_parse_capabilities()
        if not caps["ok"]:
            missing = [k for k, v in caps["details"].items() if v not in ("ok",) and not v.startswith("tesseract")]
            raise HTTPException(
                status_code=503,
                detail="Document parsing is currently unavailable. Please contact support.",
            )

    # ─ Read file and validate size ──────────────────────────────────────────
    contents = await file.read()
    size_bytes = len(contents)
    max_bytes = MAX_VIDEO_BYTES if is_video else MAX_FILE_BYTES
    if size_bytes > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"File too large ({size_bytes // (1024 * 1024)} MB). Maximum is {max_bytes // (1024 * 1024)} MB for {'videos' if is_video else 'documents'}.",
        )
    if size_bytes == 0:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    # ─ Save to disk ───────────────────────────────────────────────────────────────
    doc_id  = str(uuid.uuid4())
    ext     = VIDEO_MIME_TYPES[content_type] if is_video else SUPPORTED_MIME_TYPES[content_type]
    storage_dir  = _doc_dir(userId)
    storage_path = str(storage_dir / f"{doc_id}.{ext}")

    with open(storage_path, "wb") as fh:
        fh.write(contents)

    # ─ Create MongoDB record ───────────────────────────────────────────────────────
    now = datetime.now(timezone.utc)
    filename = file.filename or f"upload.{ext}"
    record = {
        "documentId":   doc_id,
        "userId":       userId,
        "filename":     filename,
        "contentType":  content_type,
        "sizeBytes":    size_bytes,
        "storagePath":  storage_path,
        "uploadedAt":   now,
        "parsedText":   "",
        "parseStatus":  "pending",
        "parseError":   None,
        "parsedAt":     None,
        "pageCount":    None,
        "documentType": "program",
    }
    if is_video:
        # Videos carry no extractable text: the filename IS the content.
        # Recognize the exercise from it when possible; keep the name regardless.
        display_name = _display_name_from_filename(filename)
        matched      = _match_exercise(filename)
        record.update({
            "documentType":    "form_video",
            "displayName":     display_name,
            "matchedExercise": matched,
            "parseStatus":     "complete",
            "parsedAt":        now,
            "parsedText":      f"Form example video: {display_name}"
                               + (f" (exercise: {matched})" if matched else ""),
        })
    await db.user_documents.insert_one(record)
    await db.user_documents.create_index(
        [("userId", 1), ("uploadedAt", -1)], background=True
    )

    # ─ Kick off background parse (documents only — videos are already complete) ─
    if not is_video:
        background_tasks.add_task(_run_parse, db, doc_id, storage_path, content_type)
    logger.info(
        "[DOC UPLOAD] user=%s doc=%s file=%s size=%d video=%s match=%s",
        userId, doc_id, file.filename, size_bytes, is_video,
        record.get("matchedExercise") if is_video else "-",
    )

    return {
        "documentId":      doc_id,
        "parseStatus":     record["parseStatus"],
        "documentType":    record["documentType"],
        "matchedExercise": record.get("matchedExercise"),
        "displayName":     record.get("displayName"),
    }


@documents_router.get("/documents")
async def list_documents(userId: str = Depends(get_current_user)):
    """Return all documents for the user, reverse-chronological, without parsedText."""
    from server import db

    docs = await db.user_documents.find(
        {"userId": userId},
        projection={"parsedText": 0},
    ).sort("uploadedAt", -1).to_list(200)

    return [_serialize(d) for d in docs]


@documents_router.get("/documents/{doc_id}")
async def get_document(doc_id: str, userId: str = Depends(get_current_user)):
    """Return full document including parsedText."""
    from server import db

    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")
    return _serialize(doc)


@documents_router.get("/documents/{doc_id}/file")
async def get_document_file(
    doc_id: str,
    request: Request,
    userId: str = Depends(get_current_user),
):
    """Stream a document's original file. Supports HTTP Range requests, which
    native video players (AVPlayer / ExoPlayer) require for playback/seek."""
    from server import db

    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")
    path = doc.get("storagePath", "")
    if not path or not os.path.exists(path):
        raise HTTPException(status_code=409, detail="Source file no longer on disk.")

    file_size    = os.path.getsize(path)
    content_type = doc.get("contentType") or "application/octet-stream"
    range_header = request.headers.get("range", "")

    start, end = 0, file_size - 1
    is_partial = False
    if range_header.startswith("bytes="):
        try:
            spec = range_header[len("bytes="):].split(",")[0].strip()
            s, _, e = spec.partition("-")
            if s:
                start = int(s)
                end   = int(e) if e else file_size - 1
            elif e:                       # suffix form: bytes=-N (last N bytes)
                start = max(0, file_size - int(e))
            end = min(end, file_size - 1)
            if start > end or start >= file_size:
                return Response(
                    status_code=416,
                    headers={"Content-Range": f"bytes */{file_size}"},
                )
            is_partial = True
        except ValueError:
            start, end, is_partial = 0, file_size - 1, False

    chunk_len = end - start + 1

    def iter_chunk(p: str, offset: int, length: int, block: int = 512 * 1024):
        with open(p, "rb") as fh:
            fh.seek(offset)
            remaining = length
            while remaining > 0:
                data = fh.read(min(block, remaining))
                if not data:
                    break
                remaining -= len(data)
                yield data

    headers = {
        "Accept-Ranges":  "bytes",
        "Content-Length": str(chunk_len),
    }
    if is_partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
    return StreamingResponse(
        iter_chunk(path, start, chunk_len),
        status_code=206 if is_partial else 200,
        media_type=content_type,
        headers=headers,
    )


@documents_router.post("/documents/{doc_id}/reparse")
async def reparse_document(
    doc_id: str,
    background_tasks: BackgroundTasks,
    userId: str = Depends(get_current_user),
):
    """Force a fresh parse of an existing document."""
    from server import db

    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")
    if doc.get("documentType") == "form_video":
        raise HTTPException(status_code=400, detail="Videos have no text to extract.")
    if not os.path.exists(doc["storagePath"]):
        raise HTTPException(status_code=409, detail="Source file no longer on disk. Please re-upload.")

    caps = check_parse_capabilities()
    if not caps["ok"]:
        raise HTTPException(
            status_code=503,
            detail="Document parsing is currently unavailable. Please contact support.",
        )

    await db.user_documents.update_one(
        {"documentId": doc_id},
        {"$set": {"parseStatus": "pending", "parseError": None}},
    )
    background_tasks.add_task(_run_parse, db, doc_id, doc["storagePath"], doc["contentType"])
    return {"documentId": doc_id, "parseStatus": "pending"}


@documents_router.delete("/documents/{doc_id}")
async def delete_document(doc_id: str, userId: str = Depends(get_current_user)):
    """Hard-delete a document record and its file on disk."""
    from server import db

    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")

    # Delete file from disk (best-effort — don't fail if file is already gone)
    storage_path = doc.get("storagePath", "")
    if storage_path and os.path.exists(storage_path):
        try:
            os.remove(storage_path)
        except OSError as exc:
            logger.warning("[DOC DELETE] could not remove file %s: %s", storage_path, exc)

    await db.user_documents.delete_one({"documentId": doc_id})
    return {"deleted": True, "documentId": doc_id}


# ─────────────────────────────────────────────────────────────────────────────
# PROMPT 7B — LLM plan extraction endpoints
# ─────────────────────────────────────────────────────────────────────────────

@documents_router.post("/documents/{doc_id}/build-plan")
async def build_plan_from_document(
    doc_id: str,
    userId: str = Depends(get_current_user),
):
    """
    LLM extraction: convert parsedText from a document into a proposed AnnualPlan.

    Does NOT save the plan. Returns proposedPlan + confidence for user review.
    The client must call /activate-extracted-plan to commit.
    """
    import os as _os
    from server import db

    # ── Guard: ANTHROPIC_API_KEY must be present ─────────────────────────────
    if not _os.environ.get("ANTHROPIC_API_KEY"):
        raise HTTPException(
            status_code=503,
            detail="AI extraction unavailable — ANTHROPIC_API_KEY not configured.",
        )

    # ── Validate document ownership and parse state ──────────────────────────
    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")
    if doc.get("documentType") == "form_video":
        raise HTTPException(status_code=400, detail="A form video can't be turned into a plan — upload a program document instead.")
    if doc.get("parseStatus") != "complete":
        raise HTTPException(
            status_code=400,
            detail="Document parse not yet complete. Please wait for parsing to finish.",
        )
    parsed_text = doc.get("parsedText", "").strip()
    if not parsed_text:
        raise HTTPException(
            status_code=400,
            detail="No text was extracted from this document. Try re-parsing it first.",
        )

    # ── Billing gate (no-op until BILLING_ENFORCE=1) ──────────────────────────
    # Every Build-Plan RUN spends real AI money, so each run consumes the free
    # allowance or a purchased import credit; pro is unlimited.
    from routers.billing import check_import_allowance, consume_import_allowance, record_nonpayer_cost
    allowance = await check_import_allowance(db, userId)
    if not allowance["allowed"]:
        if allowance.get("reason") == "budget_paused":
            detail = ("Imports are at capacity this month and reset on the 1st. "
                      "Import packs keep working anytime.")
        elif allowance.get("reason") == "no_allowance" and allowance.get("plan") == "pro":
            detail = ("You've used your included imports — they reset with your next billing period. "
                      "Need one now? Import packs top you up anytime.")
        else:
            detail = ("Importing a program is part of Pro — your first month is $0.99. "
                      "Or grab an import pack.")
        raise HTTPException(status_code=402, detail=detail)

    # ── Extraction cache ───────────────────────────────────────────────────────
    # Re-running Build Plan on an UNCHANGED document returns the saved result:
    # instant for the user, free for the business, and it does not consume an
    # import allowance. A changed document hashes differently and runs fresh.
    import hashlib
    content_hash = hashlib.sha256(parsed_text.encode("utf-8")).hexdigest()
    cached = await db.extraction_cache.find_one({"userId": userId, "contentHash": content_hash})
    if cached and cached.get("response"):
        response = dict(cached["response"])
        response["documentId"] = doc_id
        response["cached"] = True
        response["approxCostUsd"] = 0
        active_plan = await db.saved_plans.find_one({"userId": userId, "status": "active"})
        response["user_has_active_program"] = bool(active_plan)
        logger.info("[BUILD PLAN] user=%s doc=%s served from extraction cache (hash=%s)",
                    userId, doc_id, content_hash[:12])
        return response

    async def _cache_extraction(response: dict) -> None:
        """Best-effort save; a cache failure must never fail the import."""
        try:
            await db.extraction_cache.update_one(
                {"userId": userId, "contentHash": content_hash},
                {"$set": {"response": response, "documentId": doc_id,
                          "createdAt": datetime.now(timezone.utc).isoformat()}},
                upsert=True,
            )
        except Exception as cache_exc:
            logger.warning("[BUILD PLAN] extraction cache write failed: %s", cache_exc)

    # ── Load user profile + PRs ───────────────────────────────────────────────
    profile_doc = await db.profile.find_one({"userId": userId}) or {}
    prs_cursor  = db.prs.find({"userId": userId}).sort("date", -1).limit(10)
    prs_docs    = await prs_cursor.to_list(10)

    # ── Run LLM extraction ────────────────────────────────────────────────────
    from services.plan_extractor import extract_plan_with_week_details, build_annual_plan, log_extraction

    extraction_meta: dict = {}
    plan_dict: dict = {}
    confidence: dict = {}
    week_details: dict = {}
    success = False
    skeleton_mode = False

    try:
        extraction_meta, week_details = await extract_plan_with_week_details(
            parsed_text  = parsed_text,
            profile      = profile_doc,
            prs          = prs_docs,
        )
        extracted  = extraction_meta["extracted"]
        confidence = extracted.get("confidence", {})
        skeleton_mode = bool(confidence.get("couldn_extract_sessions", False))

        if skeleton_mode:
            # ── Single-session / insufficient document — do NOT build a plan ──
            # Do not call build_annual_plan. Do not save anything. Return
            # diagnostic info only so the frontend can surface the right UX.
            logger.info(
                "[BUILD PLAN] user=%s doc=%s skeleton=True (single-session/insufficient) — "
                "skipping build_annual_plan. summary=%s",
                userId, doc_id, confidence.get("summary", "")[:120],
            )
            await log_extraction(
                db              = db,
                user_id         = userId,
                doc_id          = doc_id,
                input_chars     = extraction_meta.get("input_chars", 0),
                output_chars    = extraction_meta.get("output_chars", 0),
                latency_seconds = extraction_meta.get("latency_seconds", 0),
                approx_cost_usd = extraction_meta.get("approx_cost_usd", 0),
                success         = True,
                skeleton_mode   = True,
            )
            await consume_import_allowance(db, userId)
            if allowance.get("reason") in ("free_allowance", "intro_allowance"):
                await record_nonpayer_cost(db, extraction_meta.get("approx_cost_usd", 0))
            active_plan = await db.saved_plans.find_one({"userId": userId, "status": "active"})
            skeleton_response = {
                "proposedPlan":           None,
                "confidence":             confidence,
                "documentId":             doc_id,
                "skeletonMode":           True,
                "skeleton_mode":          True,
                "is_likely_single_session": True,
                # The extractor is explicitly told to fill raw_exercises in
                # skeleton mode (plan_extractor.py), but this response never
                # included them — so the app redirected the user to a Review
                # screen with an empty list and "Save" rightly refused to save
                # nothing. The work was done, then dropped on the doorstep.
                "raw_exercises":          extracted.get("raw_exercises", []),
                "extraction_summary":     confidence.get("summary"),
                "user_has_active_program": bool(active_plan),
                "approxCostUsd":          extraction_meta.get("approx_cost_usd", 0),
                "latencySeconds":         extraction_meta.get("latency_seconds", 0),
            }
            await _cache_extraction(skeleton_response)
            return skeleton_response

        # Build the full AnnualPlan from the extracted structure
        plan_dict = build_annual_plan(
            extracted    = extracted,
            user_id      = userId,
            doc_id       = doc_id,
            week_details = week_details,
        )
        success = True
        await consume_import_allowance(db, userId)
        if allowance.get("reason") in ("free_allowance", "intro_allowance"):
            await record_nonpayer_cost(db, extraction_meta.get("approx_cost_usd", 0))

        logger.info(
            "[BUILD PLAN] user=%s doc=%s skeleton=%s phases=%d total_weeks=%d "
            "weeks_detailed=%s/%s cost=$%.4f",
            userId, doc_id, skeleton_mode,
            len(extracted.get("phases", [])),
            extracted.get("totalWeeks", 0),
            extraction_meta.get("weeks_detailed", 0),
            extraction_meta.get("weeks_attempted", 0),
            extraction_meta.get("approx_cost_usd", 0),
        )

    except Exception as exc:
        from services.claude_client import ClaudeTruncated

        logger.error("[BUILD PLAN] user=%s doc=%s error=%s", userId, doc_id, exc)
        await log_extraction(
            db              = db,
            user_id         = userId,
            doc_id          = doc_id,
            input_chars     = extraction_meta.get("input_chars", 0),
            output_chars    = extraction_meta.get("output_chars", 0),
            latency_seconds = extraction_meta.get("latency_seconds", 0),
            approx_cost_usd = extraction_meta.get("approx_cost_usd", 0),
            success         = False,
            skeleton_mode   = False,
        )
        if isinstance(exc, ClaudeTruncated):
            # Retrying truncates identically, so don't invite a retry.
            raise HTTPException(
                status_code=422,
                detail=(
                    "This program is too long to convert in one pass. "
                    "Split the document into smaller parts (for example one "
                    "phase or block per file) and import each part separately."
                ),
            )
        raise HTTPException(
            status_code=500,
            detail=f"Plan extraction failed: {str(exc)[:300]}",
        )

    # ── Log the extraction ────────────────────────────────────────────────────
    await log_extraction(
        db              = db,
        user_id         = userId,
        doc_id          = doc_id,
        input_chars     = extraction_meta.get("input_chars", 0),
        output_chars    = extraction_meta.get("output_chars", 0),
        latency_seconds = extraction_meta.get("latency_seconds", 0),
        approx_cost_usd = extraction_meta.get("approx_cost_usd", 0),
        success         = success,
        skeleton_mode   = skeleton_mode,
    )

    # Strip internal metadata key from the plan dict before returning
    plan_dict.pop("_has_sessions", None)

    active_plan = await db.saved_plans.find_one({"userId": userId, "status": "active"})

    full_response = {
        "proposedPlan":             plan_dict,
        "confidence":               confidence,
        "documentId":               doc_id,
        "skeletonMode":             skeleton_mode,
        "skeleton_mode":            skeleton_mode,
        "is_likely_single_session": skeleton_mode,
        "extraction_summary":       confidence.get("summary"),
        "user_has_active_program":  bool(active_plan),
        "approxCostUsd":            extraction_meta.get("approx_cost_usd", 0),
        "latencySeconds":           extraction_meta.get("latency_seconds", 0),
    }
    await _cache_extraction(full_response)
    return full_response


class ActivatePlanBody(BaseModel):
    planName:     Optional[str] = None   # user-edited name (may differ from LLM name)
    proposedPlan: dict = Field(default_factory=dict)
    startWeek:    Optional[int] = None   # 1-based; server defaults to 1 if omitted/invalid
    clientDate:   Optional[str] = None   # athlete's local YYYY-MM-DD; anchors week boundaries


@documents_router.post("/documents/{doc_id}/activate-extracted-plan")
async def activate_extracted_plan(
    doc_id: str,
    body: ActivatePlanBody,
    userId: str = Depends(get_current_user),
):
    """
    Commit an extracted plan: archive the current active plan (if any),
    save the new plan as active, and set has_imported_program=True on profile.
    """
    from server import db
    from services.plan_extractor import build_annual_plan
    from models.schemas import AnnualPlan

    # ── Validate document ownership ───────────────────────────────────────────
    doc = await db.user_documents.find_one({"documentId": doc_id})
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found.")
    if doc["userId"] != userId:
        raise HTTPException(status_code=403, detail="Not your document.")

    # ── Validate proposedPlan ─────────────────────────────────────────────────
    proposed = body.proposedPlan
    if not proposed or not proposed.get("planId"):
        raise HTTPException(status_code=400, detail="proposedPlan is missing or malformed.")

    # Apply user-edited name if provided
    if body.planName:
        proposed["name"]     = body.planName[:50]
        proposed["planName"] = f"Imported: {body.planName[:50]}"

    # Ensure ownership and sourceDocumentId are correct (don't trust frontend)
    proposed["userId"]           = userId
    proposed["sourceDocumentId"] = doc_id
    proposed["status"]           = "active"
    proposed["archivedAt"]       = None

    # Pydantic-validate the incoming dict (re-raises ValueError on bad data)
    try:
        plan = AnnualPlan(**{k: v for k, v in proposed.items() if not k.startswith("_")})
    except Exception as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Proposed plan failed validation: {str(exc)[:400]}",
        )

    now = datetime.now(timezone.utc)

    # ── Compute startDate from startWeek ──────────────────────────────────────
    # Anchor to the Monday of the current week so week boundaries always fall
    # on Monday, matching the plan's authoring assumption (Day 1 = Monday).
    # startDate = Monday_of_current_week - (startWeek - 1) * 7 days.
    # This ensures week N of the plan always runs Mon–Sun in the calendar view.
    from datetime import timedelta as _td
    start_week = max(1, body.startWeek or 1)
    if start_week > plan.totalWeeks:
        # Never silently shift the athlete onto a different week than the one
        # they picked: say what happened so the mismatch can be fixed.
        raise HTTPException(
            status_code=422,
            detail=(
                f"You picked week {start_week}, but this extracted plan only has "
                f"{plan.totalWeeks} weeks. The document may not have been read "
                f"completely — try building the plan again, or pick a week within the plan."
            ),
        )
    # Anchor week boundaries to the athlete's local calendar when the app sends
    # its date: during US evenings the server's UTC date is already tomorrow,
    # and a Sunday-evening activation would otherwise anchor to the next UTC
    # Monday and read as "week N-1" until the athlete's own Monday.
    _ref = now
    if body.clientDate:
        try:
            _ref = datetime.strptime(body.clientDate[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            _ref = now
    today_dow    = _ref.weekday()                           # 0=Mon … 6=Sun
    this_monday  = _ref - _td(days=today_dow)              # Monday of current week
    plan_start   = this_monday - _td(weeks=start_week - 1) # Monday of start_week
    plan_dict_start = plan_start.strftime("%Y-%m-%d")

    # ── Build plan dict early so the status-marking loop has something to mutate
    plan_dict = plan.model_dump(mode="json")
    plan_dict["startDate"] = plan_dict_start   # honour startWeek selection

    # ── Set CURRENT status on the phase/block that contains start_week ────────
    # The plan extractor leaves all phases/blocks as UPCOMING by default.
    # Without this, get_today_session and coach_chat find no CURRENT block and
    # fall through to a hardcoded fallback (always Week 1 / Monday).
    for _ph in plan_dict.get("phases", []):
        _p_active = _ph.get("startWeek", 1) <= start_week <= _ph.get("endWeek", 1)
        _ph["status"] = "current" if _p_active else "upcoming"
        for _bl in _ph.get("blocks", []):
            _bl["status"] = "current" if _p_active else "upcoming"

    # ── Archive current active plan (if any) ──────────────────────────────────
    active_doc = await db.saved_plans.find_one({"userId": userId, "status": "active"})
    if active_doc:
        # Snapshot lastActiveWeek before archiving
        start_date = active_doc.get("startDate", "")
        try:
            from datetime import datetime as _dt
            start = _dt.strptime(start_date[:10], "%Y-%m-%d")
            days_elapsed = (datetime.now() - start).days
            last_active_week = max(1, (days_elapsed // 7) + 1)
        except Exception:
            last_active_week = active_doc.get("lastActiveWeek", 1)

        await db.saved_plans.update_one(
            {"_id": active_doc["_id"]},
            {"$set": {
                "status":         "archived",
                "archivedAt":     now.isoformat(),
                "lastActiveWeek": last_active_week,
            }},
        )
        logger.info(
            "[ACTIVATE PLAN] archived prior plan=%s for user=%s",
            active_doc.get("planId"), userId,
        )

    # ── Save new plan ─────────────────────────────────────────────────────────
    # plan_dict was already built and mutated above (startDate + statuses).
    plan_dict["_saved_at"] = now.isoformat()
    if not plan_dict.get("createdAt"):
        plan_dict["createdAt"] = now.isoformat()

    # ── Backfill sessionExerciseId for exercises extracted from documents ─────
    # The document parser does not assign UUIDs — we do it here at activation time.
    import uuid as _uuid
    for _ph in plan_dict.get("phases", []):
        for _bl in _ph.get("blocks", []):
            for _wk in _bl.get("weeks", []):
                for _sess in _wk.get("sessions", []):
                    for _ex in _sess.get("exercises", []):
                        if not _ex.get("sessionExerciseId"):
                            _ex["sessionExerciseId"] = str(_uuid.uuid4())

    # ── Uploaded plans keep ONLY their own warm-up / cool-down ────────────────
    # The extractor can now emit category 'warmup'/'cooldown' (plan_extractor),
    # so whatever the document itself prescribes survives untouched. Nothing is
    # auto-seeded into imported plans any more — the shared default templates
    # live in services/warmup_cooldown.py for the endpoints that serve them.

    await db.saved_plans.replace_one(
        {"planId": plan.planId},
        plan_dict,
        upsert=True,
    )

    # ── Update profile ────────────────────────────────────────────────────────
    # Also write currentWeek + programStartDate so that all legacy readers
    # (today.tsx, coach_chat, 13+ endpoints) see the correct week immediately.
    # Matches the pattern in server.py reactivate endpoint (line 583-595).
    from routers.program import _store as _prog_store  # local import — avoids circular dep
    await db.profile.update_one(
        {"userId": userId},
        {"$set": {
            "has_imported_program": True,
            "onboardingComplete":   True,
            "training_mode":        "program",
            "currentWeek":          start_week,
            "programStartDate":     plan_dict_start,
            "updatedAt":            now,
        }},
        upsert=True,
    )
    # Mirror onboarding completion onto db.users — GET /auth/me reads that, and
    # the launch screen treats it as authoritative. Without this, users who set
    # up by importing a program are bounced back to onboarding on every launch.
    await db.users.update_one({"userId": userId}, {"$set": {"onboardingComplete": True}})
    _prog_store["plans"].pop(userId, None)   # evict cache — force re-fetch with new startDate

    logger.info(
        "[ACTIVATE PLAN] saved new plan=%s for user=%s doc=%s",
        plan.planId, userId, doc_id,
    )

    return {"success": True, "planId": plan.planId}
