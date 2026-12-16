"""Lightweight Starlette HTTP API bridge for the React PWA (VITE_API_BASE_URL)."""

from __future__ import annotations

import base64
import os
import traceback
from typing import Any, Optional

import anyio
import uvicorn
from starlette.applications import Starlette
from starlette.datastructures import UploadFile
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from src.db import get_supabase_client, save_oauth_refresh_token
from src.discovery import run_discovery
from src.ingest import ingest_from_screenshots, ingest_from_text, ingest_from_url
from src.profile_parser import parse_and_save_profile
from src.tailor import tailor_resume_for_job, tailor_resume_from_jd


def _allowed_origins() -> list[str]:
    extra = [o.strip() for o in os.getenv("CORS_ORIGINS", "").split(",") if o.strip()]
    defaults = [
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "https://job-apply.abhiview.in",
    ]
    return list(dict.fromkeys(defaults + extra))


def _authenticate_request(request: Request) -> str:
    """Verify the Bearer Supabase JWT and return the authenticated user's UUID."""
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise PermissionError("Missing Bearer token.")
    token = auth_header.removeprefix("Bearer ").strip()
    if not token:
        raise PermissionError("Empty Bearer token.")

    sb = get_supabase_client(use_service_role=False)
    user_resp = sb.auth.get_user(token)
    user = getattr(user_resp, "user", None)
    if not user or not getattr(user, "id", None):
        raise PermissionError("Invalid or expired Supabase session.")
    return str(user.id)


def _error_response(exc: Exception) -> JSONResponse:
    traceback.print_exc()
    msg = str(exc)
    is_upstream_busy = any(
        tok in msg
        for tok in ("503", "504", "429", "UNAVAILABLE", "DEADLINE_EXCEEDED", "RESOURCE_EXHAUSTED", "timed out")
    )
    status = 503 if is_upstream_busy else 400
    return JSONResponse({"error": msg}, status_code=status)


async def health(_request: Request) -> JSONResponse:
    return JSONResponse({"status": "ok"})


async def store_google_token(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        body: dict[str, Any] = await request.json()
        refresh_token = str(body.get("provider_refresh_token") or "").strip()
        if not refresh_token:
            return JSONResponse({"error": "provider_refresh_token is required."}, status_code=400)
        await anyio.to_thread.run_sync(
            lambda: save_oauth_refresh_token(
                user_id=user_id,
                refresh_token=refresh_token,
                provider="google",
                provider_email=body.get("provider_email"),
                scopes=body.get("scopes"),
            )
        )
        return JSONResponse({"connected": True})
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def parse_resume_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        form = await request.form()
        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            return JSONResponse({"error": "Missing uploaded resume file."}, status_code=400)
        file_bytes = await upload.read()
        filename = upload.filename or "resume.pdf"
        profile = await anyio.to_thread.run_sync(
            lambda: parse_and_save_profile(user_id=user_id, file_bytes=file_bytes, filename=filename)
        )
        return JSONResponse(
            {
                "profile": profile.model_dump(mode="json"),
                "resume_storage_path": f"{user_id}/source/{filename}",
            }
        )
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def ingest_url_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        body = await request.json()
        url = str(body.get("url") or "").strip()
        res = await anyio.to_thread.run_sync(
            lambda: ingest_from_url(url, user_id=user_id, dry_run=False)
        )
        return JSONResponse(res.model_dump(mode="json"))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def ingest_text_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        body = await request.json()
        raw_text = str(body.get("raw_text") or "")
        saved_url: Optional[str] = body.get("saved_url")
        res = await anyio.to_thread.run_sync(
            lambda: ingest_from_text(raw_text, saved_url=saved_url, user_id=user_id, dry_run=False)
        )
        return JSONResponse(res.model_dump(mode="json"))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def ingest_screenshots_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        form = await request.form()
        items = [item for item in form.getlist("screenshots") if isinstance(item, UploadFile)]
        if not items or len(items) > 3:
            return JSONResponse({"error": "Upload between 1 and 3 screenshots."}, status_code=400)

        payload: list[tuple[bytes, str]] = []
        for item in items:
            raw = await item.read()
            mime = item.content_type or item.filename or "image/png"
            payload.append((raw, mime))

        saved_url_val = form.get("saved_url")
        saved_url = str(saved_url_val) if saved_url_val else None
        res = await anyio.to_thread.run_sync(
            lambda: ingest_from_screenshots(payload, saved_url=saved_url, user_id=user_id, dry_run=False)
        )
        return JSONResponse(res.model_dump(mode="json"))
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def _parse_json_dict(request: Request) -> dict[str, Any]:
    try:
        parsed = await request.json()
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _extract_tailor_options(body: dict[str, Any]) -> tuple[Optional[str], Optional[list[str]], bool]:
    custom_instructions = str(body.get("custom_instructions") or "").strip() or None
    raw_extra = body.get("extra_keywords")
    extra_keywords = (
        [str(k).strip() for k in raw_extra if str(k).strip()]
        if isinstance(raw_extra, list)
        else None
    )
    save_extra = bool(body.get("save_extra_keywords", False))
    return custom_instructions, extra_keywords, save_extra


async def tailor_job_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        job_id = request.path_params["job_id"]
        body = await _parse_json_dict(request)
        custom_instructions, extra_keywords, save_extra = _extract_tailor_options(body)

        res = await anyio.to_thread.run_sync(
            lambda: tailor_resume_for_job(
                user_id=user_id,
                job_id=job_id,
                dry_run=False,
                custom_instructions=custom_instructions,
                extra_keywords=extra_keywords,
                save_extra_keywords_to_profile=save_extra,
            )
        )
        return JSONResponse(
            {
                "storage_path": res["storage_path"],
                "pdf_url": res["pdf_url"],
                "tailoring_mode": res.get("tailoring_mode"),
                "matched_keywords": res.get("matched_keywords", []),
                "missing_keywords": res.get("missing_keywords", []),
                "keyword_match_pct": res.get("keyword_match_pct", 0),
            }
        )
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def tailor_jd_endpoint(request: Request) -> JSONResponse:
    """Tailor a single-page resume directly from pasted JD text without creating a job/company."""
    try:
        user_id = _authenticate_request(request)
        body = await _parse_json_dict(request)
        jd_text = str(body.get("jd_text") or "").strip()
        if len(jd_text) < 60:
            return JSONResponse(
                {"error": "Paste at least 60 characters of the job description."},
                status_code=400,
            )
        role_title = str(body.get("role_title") or "").strip() or None
        custom_instructions, extra_keywords, save_extra = _extract_tailor_options(body)

        res = await anyio.to_thread.run_sync(
            lambda: tailor_resume_from_jd(
                user_id=user_id,
                jd_text=jd_text,
                role_title=role_title,
                custom_instructions=custom_instructions,
                extra_keywords=extra_keywords,
                save_extra_keywords_to_profile=save_extra,
            )
        )
        pdf_b64 = base64.b64encode(res["pdf_bytes"]).decode("ascii")
        return JSONResponse(
            {
                "pdf_base64": pdf_b64,
                "candidate_name": res.get("candidate_name", "Candidate"),
                "role_title": res.get("role_title", "Target Role"),
                "tailoring_mode": res.get("tailoring_mode"),
                "matched_keywords": res.get("matched_keywords", []),
                "missing_keywords": res.get("missing_keywords", []),
                "keyword_match_pct": res.get("keyword_match_pct", 0),
                "metrics": res.get("metrics", {}),
            }
        )
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


async def discover_jobs_endpoint(request: Request) -> JSONResponse:
    try:
        user_id = _authenticate_request(request)
        body: dict[str, Any] = {}
        try:
            parsed = await request.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            body = {}

        search_query = str(body.get("search_query") or "").strip() or None
        raw_max_eval = body.get("max_evaluations", 15)
        try:
            max_eval = max(1, min(30, int(raw_max_eval)))
        except (TypeError, ValueError):
            max_eval = 15

        res = await anyio.to_thread.run_sync(
            lambda: run_discovery(
                user_id=user_id,
                search_query=search_query,
                include_ats=True,
                include_jobspy=False,
                include_remote_feeds=True,
                max_gemini_evaluations=max_eval,
                dry_run=False,
                allow_heuristic_fallback=True,
            )
        )
        return JSONResponse(
            {
                "evaluated_count": len(res.get("evaluated_jobs", [])),
                "persisted_count": res.get("persisted_count", 0),
                "stats": res.get("stats", {}),
            }
        )
    except PermissionError as exc:
        return JSONResponse({"error": str(exc)}, status_code=401)
    except Exception as exc:
        return _error_response(exc)


app = Starlette(
    routes=[
        Route("/health", health, methods=["GET"]),
        Route("/integrations/google-token", store_google_token, methods=["POST"]),
        Route("/profile/parse-resume", parse_resume_endpoint, methods=["POST"]),
        Route("/ingest/url", ingest_url_endpoint, methods=["POST"]),
        Route("/ingest/text", ingest_text_endpoint, methods=["POST"]),
        Route("/ingest/screenshots", ingest_screenshots_endpoint, methods=["POST"]),
        Route("/jobs/discover", discover_jobs_endpoint, methods=["POST"]),
        Route("/jobs/{job_id}/tailor", tailor_job_endpoint, methods=["POST"]),
        Route("/resume/tailor-jd", tailor_jd_endpoint, methods=["POST"]),
    ],
    middleware=[
        Middleware(
            CORSMiddleware,
            allow_origins=_allowed_origins(),
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
        ),
    ],
)


if __name__ == "__main__":
    uvicorn.run("src.api:app", host="127.0.0.1", port=8000, reload=False)
