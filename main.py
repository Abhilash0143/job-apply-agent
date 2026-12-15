"""CLI entrypoint orchestrating discovery, tailoring, outreach drafting, ingestion, and expansion."""

from __future__ import annotations

import argparse
import json
import mimetypes
from pathlib import Path
from typing import Any, Optional

from src.db import get_supabase_client
from src.discovery import GeminiRateLimiter, run_discovery
from src.expand_companies import expand_target_companies
from src.ingest import ingest_job
from src.outreach import create_outreach_draft
from src.tailor import tailor_resume_for_job


def _resolve_target_user_ids(user_id: Optional[str]) -> list[str]:
    if user_id:
        return [user_id]
    sb = get_supabase_client(use_service_role=True)
    res = (
        sb.table("candidate_profiles")
        .select("user_id,profile_json")
        .eq("is_active", True)
        .execute()
    )
    users: list[str] = []
    for row in res.data or []:
        pj = row.get("profile_json") or {}
        if row.get("user_id") and isinstance(pj, dict) and pj:
            users.append(row["user_id"])
    return users


def run_tailor_for_user(
    user_id: str,
    *,
    limit: int = 5,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Tailor single-page PDF resumes for shortlisted/queued jobs lacking a tailored resume."""
    sb = get_supabase_client(use_service_role=True)
    jobs_res = (
        sb.table("jobs")
        .select("id,title,company,status")
        .eq("user_id", user_id)
        .in_("status", ["SHORTLISTED", "QUEUED"])
        .order("fit_score", desc=True)
        .limit(limit * 2)
        .execute()
    )
    existing_res = (
        sb.table("tailored_resumes")
        .select("job_id")
        .eq("user_id", user_id)
        .execute()
    )
    already_tailored = {r["job_id"] for r in (existing_res.data or []) if r.get("job_id")}
    targets = [j for j in (jobs_res.data or []) if j["id"] not in already_tailored][:limit]

    limiter = GeminiRateLimiter()
    tailored_ids: list[str] = []
    errors: list[dict[str, str]] = []

    for job in targets:
        limiter.wait()
        try:
            tailor_resume_for_job(user_id, job["id"], dry_run=dry_run)
            tailored_ids.append(job["id"])
        except Exception as exc:
            errors.append({"job_id": job["id"], "error": str(exc)})

    return {
        "user_id": user_id,
        "targeted": len(targets),
        "tailored_count": len(tailored_ids),
        "tailored_job_ids": tailored_ids,
        "errors": errors,
    }


def run_draft_outreach_for_user(
    user_id: str,
    *,
    limit: int = 5,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Create grounded Gmail Draft outreach emails for shortlisted/queued jobs."""
    sb = get_supabase_client(use_service_role=True)
    jobs_res = (
        sb.table("jobs")
        .select("id,title,company,status")
        .eq("user_id", user_id)
        .in_("status", ["SHORTLISTED", "QUEUED"])
        .order("fit_score", desc=True)
        .limit(limit * 2)
        .execute()
    )
    existing_res = (
        sb.table("outreach_emails")
        .select("job_id")
        .eq("user_id", user_id)
        .execute()
    )
    already_drafted = {r["job_id"] for r in (existing_res.data or []) if r.get("job_id")}
    targets = [j for j in (jobs_res.data or []) if j["id"] not in already_drafted][:limit]

    limiter = GeminiRateLimiter()
    drafted_ids: list[str] = []
    errors: list[dict[str, str]] = []

    for job in targets:
        limiter.wait()
        try:
            create_outreach_draft(user_id, job["id"], dry_run=dry_run)
            drafted_ids.append(job["id"])
        except Exception as exc:
            errors.append({"job_id": job["id"], "error": str(exc)})

    return {
        "user_id": user_id,
        "targeted": len(targets),
        "drafted_count": len(drafted_ids),
        "drafted_job_ids": drafted_ids,
        "errors": errors,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Job Apply Agent CLI orchestrator.")
    parser.add_argument(
        "--stage",
        required=True,
        choices=[
            "discover",
            "tailor",
            "draft-outreach",
            "discover-tailor-draft",
            "ingest",
            "expand",
        ],
    )
    parser.add_argument("--user-id", default=None, help="Target Supabase user UUID (all active users if omitted)")
    parser.add_argument("--dry-run", action="store_true", help="Run without writing to Supabase/Gmail")
    parser.add_argument("--search-query", default=None, help="Optional role search query override")
    parser.add_argument("--companies", nargs="*", default=None, help="Optional subset of ATS company slugs")
    parser.add_argument("--max-eval", type=int, default=35, help="Max discovered jobs evaluated per user")
    parser.add_argument("--limit", type=int, default=10, help="Max jobs tailored/drafted per user")
    parser.add_argument("--max-probes", type=int, default=25, help="Max ATS probes for expand stage")
    parser.add_argument("--url", default=None, help="Tier 1 URL for ingest stage")
    parser.add_argument("--text", default=None, help="Tier 2 pasted JD text for ingest stage")
    parser.add_argument("--screenshots", nargs="*", default=None, help="Tier 3 image paths for ingest stage")
    parser.add_argument("--saved-url", default=None, help="Preserved URL for Tier 2/3 ingest stage")
    args = parser.parse_args()

    if args.stage == "expand":
        result = expand_target_companies(max_probes=args.max_probes, dry_run=args.dry_run)
        print(json.dumps(result, indent=2))
        return

    if args.stage == "ingest":
        shots = None
        if args.screenshots:
            shots = []
            for p_str in args.screenshots:
                p = Path(p_str)
                mime, _ = mimetypes.guess_type(p.name)
                shots.append((p.read_bytes(), mime or p.name))
        res = ingest_job(
            url=args.url,
            raw_text=args.text,
            screenshots=shots,
            saved_url=args.saved_url,
            user_id=args.user_id,
            dry_run=args.dry_run,
        )
        print(res.model_dump_json(indent=2))
        return

    if args.dry_run and not args.user_id and args.stage == "discover":
        summary = run_discovery(
            company_slugs=args.companies,
            search_query=args.search_query,
            max_gemini_evaluations=args.max_eval,
            dry_run=True,
        )
        print(
            json.dumps(
                {
                    "stage": args.stage,
                    "dry_run": True,
                    "stats": summary["stats"],
                    "evaluated_count": len(summary["evaluated_jobs"]),
                    "gemini_errors": summary["gemini_errors"][:3],
                },
                indent=2,
            )
        )
        return

    user_ids = _resolve_target_user_ids(args.user_id)
    if not user_ids:
        print(json.dumps({"stage": args.stage, "users_processed": 0, "message": "No active user profiles found."}, indent=2))
        return

    report: dict[str, Any] = {"stage": args.stage, "dry_run": args.dry_run, "users": {}}
    for uid in user_ids:
        user_out: dict[str, Any] = {}
        if args.stage in {"discover", "discover-tailor-draft"}:
            disc = run_discovery(
                user_id=uid,
                company_slugs=args.companies,
                search_query=args.search_query,
                max_gemini_evaluations=args.max_eval,
                dry_run=args.dry_run,
            )
            user_out["discover"] = {
                "stats": disc["stats"],
                "evaluated_count": len(disc["evaluated_jobs"]),
                "persisted_count": disc["persisted_count"],
                "expired_stale_count": disc["expired_stale_count"],
                "gemini_errors": disc["gemini_errors"][:3],
            }
        if args.stage in {"tailor", "discover-tailor-draft"}:
            user_out["tailor"] = run_tailor_for_user(uid, limit=args.limit, dry_run=args.dry_run)
        if args.stage in {"draft-outreach", "discover-tailor-draft"}:
            user_out["draft_outreach"] = run_draft_outreach_for_user(
                uid, limit=args.limit, dry_run=args.dry_run
            )
        report["users"][uid] = user_out

    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
