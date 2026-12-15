"""Multi-user background worker polling QUEUED jobs and APPROVED_TO_SEND outreach emails."""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Optional

import requests
from playwright.sync_api import Page, sync_playwright

from src.config import CandidateProfile, get_settings
from src.db import (
    get_candidate_profile,
    get_supabase_client,
    log_application_event,
    upload_user_file,
)
from src.outreach import send_approved_outreach
from src.session_manager import (
    create_authenticated_context,
    detect_auth_or_captcha,
    detect_portal_from_url,
    load_user_storage_state,
    persist_context_storage_state,
    wait_for_manual_authentication,
)

_FINAL_SUBMIT_PATTERN = re.compile(
    r"\b(submit(\s+application)?|send\s+application|complete\s+application|confirm\s+and\s+apply)\b",
    re.IGNORECASE,
)

_APPLY_TRIGGER_SELECTORS = (
    "button:has-text('Easy Apply')",
    "button:has-text('Apply Now')",
    "a:has-text('Apply Now')",
    "button:has-text('Apply for this job')",
    "a:has-text('Apply for this job')",
    "button:has-text('Apply')",
)


def human_delay(
    min_seconds: Optional[float] = None,
    max_seconds: Optional[float] = None,
) -> float:
    """Sleep for a randomized 2-5s interval between Playwright actions."""
    settings = get_settings()
    low = min_seconds if min_seconds is not None else settings.playwright_min_delay_seconds
    high = max_seconds if max_seconds is not None else settings.playwright_max_delay_seconds
    if high <= 0:
        return 0.0
    duration = random.uniform(low, max(low, high))
    time.sleep(duration)
    return duration


def count_applications_today(user_id: str, *, client: Any = None) -> int:
    """Count READY_TO_SUBMIT / SUBMITTED events today for DAILY_APPLICATION_CAP enforcement."""
    sb = client or get_supabase_client(use_service_role=True)
    day_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    day_end = day_start + timedelta(days=1)
    res = (
        sb.table("application_logs")
        .select("id", count="exact")
        .eq("user_id", user_id)
        .in_("action", ["READY_TO_SUBMIT", "SUBMITTED"])
        .gte("created_at", day_start.isoformat())
        .lt("created_at", day_end.isoformat())
        .execute()
    )
    if getattr(res, "count", None) is not None:
        return int(res.count)
    return len(res.data or [])


def _split_name(full_name: Optional[str]) -> tuple[str, str]:
    parts = (full_name or "").strip().split()
    if not parts:
        return "", ""
    if len(parts) == 1:
        return parts[0], ""
    return parts[0], " ".join(parts[1:])


def _resolve_field_value(descriptor: str, profile: CandidateProfile) -> Optional[str]:
    """Match an input descriptor (name/id/label/placeholder) to a verified profile field."""
    d = descriptor.lower()
    first_name, last_name = _split_name(profile.full_name)

    if any(k in d for k in ("first_name", "firstname", "first name", "given-name", "fname")):
        return first_name or None
    if any(k in d for k in ("last_name", "lastname", "last name", "family-name", "surname", "lname")):
        return last_name or None
    if any(k in d for k in ("full_name", "fullname", "full name", "your name", "candidate name")) or d.strip() == "name":
        return profile.full_name
    if "email" in d or "e-mail" in d:
        return profile.email
    if any(k in d for k in ("phone", "mobile", "telephone", "contact number", "tel")):
        return profile.phone
    if "linkedin" in d:
        return profile.linkedin_url
    if "github" in d:
        return profile.github_url
    if any(k in d for k in ("portfolio", "website", "personal site", "blog")):
        return profile.portfolio_url
    if any(k in d for k in ("city", "location", "current location", "address")):
        return profile.location
    return None


def fill_application_form(
    page: Page,
    profile: CandidateProfile,
    *,
    resume_pdf_path: Optional[Path] = None,
    action_delay: tuple[float, float] = (2.0, 5.0),
) -> dict[str, Any]:
    """Fill visible form fields and attach resume PDF, stopping BEFORE any Submit button."""
    filled_fields: list[str] = []
    attached_resume = False

    if resume_pdf_path and resume_pdf_path.is_file():
        file_inputs = page.locator("input[type='file']")
        for idx in range(file_inputs.count()):
            el = file_inputs.nth(idx)
            try:
                accept = (el.get_attribute("accept") or "").lower()
                if accept and "pdf" not in accept and "*" not in accept and "application/" not in accept:
                    continue
                el.set_input_files(str(resume_pdf_path))
                attached_resume = True
                human_delay(*action_delay)
                break
            except Exception:
                continue

    text_inputs = page.locator(
        "input:not([type='hidden']):not([type='file']):not([type='submit']):not([type='button'])"
        ":not([type='checkbox']):not([type='radio']):not([type='password'])"
    )

    for idx in range(min(text_inputs.count(), 30)):
        field = text_inputs.nth(idx)
        try:
            if not field.is_visible() or not field.is_editable():
                continue
            current_val = (field.input_value() or "").strip()
            if current_val:
                continue

            attrs = field.evaluate(
                """el => {
                    let labelText = '';
                    if (el.id) {
                        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
                        if (lbl) labelText = lbl.innerText || '';
                    }
                    if (!labelText && el.closest('label')) {
                        labelText = el.closest('label').innerText || '';
                    }
                    return [
                        el.getAttribute('name') || '',
                        el.getAttribute('id') || '',
                        el.getAttribute('placeholder') || '',
                        el.getAttribute('aria-label') || '',
                        el.getAttribute('autocomplete') || '',
                        labelText
                    ].join(' ');
                }"""
            )
            value = _resolve_field_value(attrs, profile)
            if value:
                field.fill(value)
                filled_fields.append(attrs.strip()[:60] or f"field_{idx}")
                human_delay(*action_delay)
        except Exception:
            continue

    submit_button_found = False
    submit_candidates = page.locator("button[type='submit'], input[type='submit'], button")
    for idx in range(min(submit_candidates.count(), 40)):
        btn = submit_candidates.nth(idx)
        try:
            if not btn.is_visible():
                continue
            btn_text = (btn.inner_text() or btn.get_attribute("value") or "").strip()
            btn_type = (btn.get_attribute("type") or "").lower()
            if btn_type == "submit" or _FINAL_SUBMIT_PATTERN.search(btn_text):
                submit_button_found = True
                btn.scroll_into_view_if_needed()
                break
        except Exception:
            continue

    return {
        "filled_fields": filled_fields,
        "attached_resume": attached_resume,
        "submit_button_detected_and_paused": submit_button_found,
    }


def _maybe_click_apply_trigger(page: Page, action_delay: tuple[float, float]) -> bool:
    """Click an initial Apply/Easy Apply trigger if no form fields are visible yet (never Submit)."""
    visible_inputs = page.locator("input[type='file'], input[type='email'], input[name*='email']")
    if visible_inputs.count() > 0:
        return False

    for selector in _APPLY_TRIGGER_SELECTORS:
        loc = page.locator(selector)
        if loc.count() == 0:
            continue
        btn = loc.first
        try:
            if not btn.is_visible():
                continue
            label = (btn.inner_text() or "").strip()
            if _FINAL_SUBMIT_PATTERN.search(label):
                continue
            btn.click()
            human_delay(*action_delay)
            return True
        except Exception:
            continue
    return False


def _download_user_resume_pdf(
    user_id: str,
    job_id: str,
    temp_dir: Path,
    *,
    client: Any,
) -> Optional[Path]:
    """Download the job's tailored PDF (or fallback uploaded resume PDF) to temp_dir."""
    sb = client
    bucket = get_settings().resumes_bucket
    storage_path: Optional[str] = None

    tr_res = (
        sb.table("tailored_resumes")
        .select("storage_path")
        .eq("user_id", user_id)
        .eq("job_id", job_id)
        .limit(1)
        .execute()
    )
    if tr_res.data and tr_res.data[0].get("storage_path"):
        storage_path = tr_res.data[0]["storage_path"]
    else:
        prof = get_candidate_profile(user_id, client=sb)
        if prof and (prof.get("resume_storage_path") or "").lower().endswith(".pdf"):
            storage_path = prof["resume_storage_path"]

    if not storage_path:
        return None

    pdf_bytes = sb.storage.from_(bucket).download(storage_path)
    out_path = temp_dir / f"{job_id}_resume.pdf"
    out_path.write_bytes(pdf_bytes)
    return out_path


def _open_browser_context(
    pw: Any,
    user_id: str,
    portal: str,
    *,
    headless: bool,
    client: Any,
) -> tuple[Any, Any, bool]:
    """Attach to user's open Chrome (CDP :9222) or launch real Chrome persistent profile."""
    if headless:
        browser = pw.chromium.launch(headless=True)
        context = create_authenticated_context(browser, user_id, portal, client=client)
        return browser, context, True

    cdp_url = os.getenv("CHROME_CDP_URL", "http://127.0.0.1:9222").rstrip("/")
    try:
        probe = requests.get(f"{cdp_url}/json/version", timeout=0.5)
        if probe.ok:
            browser = pw.chromium.connect_over_cdp(cdp_url)
            context = browser.contexts[0] if browser.contexts else browser.new_context()
            return browser, context, False
    except Exception:
        pass

    profile_dir = Path.home() / ".job-apply-agent" / "chrome-profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    launch_kwargs: dict[str, Any] = {
        "user_data_dir": str(profile_dir),
        "headless": False,
        "ignore_default_args": ["--enable-automation"],
        "args": ["--disable-blink-features=AutomationControlled", "--start-maximized"],
        "no_viewport": True,
    }
    try:
        context = pw.chromium.launch_persistent_context(channel="chrome", **launch_kwargs)
    except Exception:
        context = pw.chromium.launch_persistent_context(**launch_kwargs)

    saved_state = load_user_storage_state(user_id, portal, client=client)
    if saved_state and isinstance(saved_state.get("cookies"), list):
        try:
            context.add_cookies(saved_state["cookies"])
        except Exception:
            pass
    return None, context, True


def process_queued_job(
    job: dict[str, Any],
    *,
    headless: bool = False,
    wait_for_auth: bool = True,
    pause_for_confirmation: bool = False,
    keep_open_for_user: bool = False,
    dry_run: bool = False,
    action_delay: Optional[tuple[float, float]] = None,
    client: Any = None,
) -> dict[str, Any]:
    """Run headed Playwright pre-submit workflow for a single QUEUED job."""
    settings = get_settings()
    delay_range = action_delay or (
        settings.playwright_min_delay_seconds,
        settings.playwright_max_delay_seconds,
    )
    sb = client or get_supabase_client(use_service_role=True)
    user_id = job["user_id"]
    job_id = job["id"]
    target_url = (job.get("apply_url") or job.get("canonical_url") or job.get("saved_url") or "").strip()

    if not target_url:
        if not dry_run:
            sb.table("jobs").update({"status": "FAILED"}).eq("id", job_id).eq("user_id", user_id).execute()
            log_application_event(
                user_id=user_id,
                job_id=job_id,
                action="WORKER_ERROR",
                status="FAILED",
                details={"reason": "Missing apply_url/canonical_url."},
                client=sb,
            )
        return {"job_id": job_id, "status": "FAILED", "reason": "Missing apply_url"}

    profile_row = get_candidate_profile(user_id, client=sb)
    if not profile_row or not profile_row.get("profile_json"):
        return {"job_id": job_id, "status": "FAILED", "reason": "Missing candidate profile"}
    profile = CandidateProfile.model_validate(profile_row["profile_json"])
    portal = detect_portal_from_url(target_url)

    if not dry_run:
        sb.table("jobs").update({"status": "IN_PROGRESS"}).eq("id", job_id).eq("user_id", user_id).execute()

    with tempfile.TemporaryDirectory() as tmpdir:
        resume_pdf_path = None if dry_run else _download_user_resume_pdf(user_id, job_id, Path(tmpdir), client=sb)

        with sync_playwright() as pw:
            browser, context, close_on_exit = _open_browser_context(
                pw, user_id, portal, headless=headless, client=sb
            )
            try:
                page = context.new_page()
                page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
                human_delay(*delay_range)

                blocker = detect_auth_or_captcha(page)
                if blocker:
                    if not dry_run:
                        sb.table("jobs").update({"status": "AUTH_REQUIRED"}).eq("id", job_id).eq("user_id", user_id).execute()
                    if wait_for_auth and not headless and not dry_run:
                        authed = wait_for_manual_authentication(
                            page,
                            context,
                            user_id,
                            portal,
                            job_id=job_id,
                            client=sb,
                        )
                        if not authed:
                            return {"job_id": job_id, "status": "AUTH_REQUIRED", "blocker": blocker}
                        sb.table("jobs").update({"status": "IN_PROGRESS"}).eq("id", job_id).eq("user_id", user_id).execute()
                    else:
                        return {"job_id": job_id, "status": "AUTH_REQUIRED", "blocker": blocker}

                if _maybe_click_apply_trigger(page, delay_range):
                    blocker_after = detect_auth_or_captcha(page)
                    if blocker_after:
                        if not dry_run:
                            sb.table("jobs").update({"status": "AUTH_REQUIRED"}).eq("id", job_id).eq("user_id", user_id).execute()
                        return {"job_id": job_id, "status": "AUTH_REQUIRED", "blocker": blocker_after}

                fill_report = fill_application_form(
                    page,
                    profile,
                    resume_pdf_path=resume_pdf_path,
                    action_delay=delay_range,
                )

                screenshot_storage_path: Optional[str] = None
                if not dry_run:
                    persist_context_storage_state(context, user_id, portal, client=sb)
                    screenshot_bytes = page.screenshot(full_page=False)
                    screenshot_storage_path = upload_user_file(
                        user_id=user_id,
                        relative_path=f"screenshots/{job_id}_ready.png",
                        data=screenshot_bytes,
                        content_type="image/png",
                        client=sb,
                    )
                    sb.table("jobs").update({"status": "READY_TO_SUBMIT"}).eq("id", job_id).eq("user_id", user_id).execute()
                    log_application_event(
                        user_id=user_id,
                        job_id=job_id,
                        action="READY_TO_SUBMIT",
                        status="READY_TO_SUBMIT",
                        details={"portal": portal, **fill_report},
                        screenshot_path=screenshot_storage_path,
                        client=sb,
                    )

                if pause_for_confirmation and not headless:
                    input(
                        f"\n[READY_TO_SUBMIT] Review {job.get('title')} @ {job.get('company')} "
                        f"in the open browser and press Enter when finished..."
                    )
                elif keep_open_for_user and not headless:
                    # Keep the tab open up to 20 minutes until the user closes it.
                    deadline = time.monotonic() + 1200
                    while time.monotonic() < deadline:
                        try:
                            if page.is_closed():
                                break
                            time.sleep(1.0)
                        except Exception:
                            break

                return {
                    "job_id": job_id,
                    "portal": portal,
                    "status": "READY_TO_SUBMIT",
                    "screenshot_path": screenshot_storage_path,
                    **fill_report,
                }
            finally:
                if close_on_exit:
                    try:
                        context.close()
                    except Exception:
                        pass
                    if browser is not None:
                        try:
                            browser.close()
                        except Exception:
                            pass


def run_worker_cycle(
    *,
    user_id: Optional[str] = None,
    headless: bool = False,
    wait_for_auth: bool = True,
    pause_for_confirmation: bool = False,
    dry_run: bool = False,
    client: Any = None,
) -> dict[str, Any]:
    """Run one poll cycle across QUEUED jobs and APPROVED_TO_SEND outreach emails."""
    settings = get_settings()
    sb = client or get_supabase_client(use_service_role=True)

    # 1. Poll QUEUED applications
    jobs_query = (
        sb.table("jobs")
        .select("*")
        .eq("status", "QUEUED")
        .order("created_at", desc=False)
        .limit(settings.daily_application_cap)
    )
    if user_id:
        jobs_query = jobs_query.eq("user_id", user_id)
    queued_jobs = jobs_query.execute().data or []

    application_results: list[dict[str, Any]] = []
    daily_counts: dict[str, int] = {}

    for job in queued_jobs:
        uid = job["user_id"]
        if uid not in daily_counts:
            daily_counts[uid] = count_applications_today(uid, client=sb)
        if daily_counts[uid] >= settings.daily_application_cap:
            application_results.append(
                {
                    "job_id": job["id"],
                    "user_id": uid,
                    "status": "SKIPPED_DAILY_CAP",
                    "daily_cap": settings.daily_application_cap,
                }
            )
            continue

        result = process_queued_job(
            job,
            headless=headless,
            wait_for_auth=wait_for_auth,
            pause_for_confirmation=pause_for_confirmation,
            dry_run=dry_run,
            client=sb,
        )
        application_results.append(result)
        if result.get("status") == "READY_TO_SUBMIT":
            daily_counts[uid] += 1

    # 2. Poll APPROVED_TO_SEND outreach emails across users
    outreach_query = (
        sb.table("outreach_emails")
        .select("user_id")
        .eq("status", "APPROVED_TO_SEND")
    )
    if user_id:
        outreach_query = outreach_query.eq("user_id", user_id)
    approved_rows = outreach_query.execute().data or []
    approved_users = sorted({row["user_id"] for row in approved_rows if row.get("user_id")})

    outreach_results: dict[str, Any] = {}
    for uid in approved_users:
        outreach_results[uid] = send_approved_outreach(uid, dry_run=dry_run)

    return {
        "queued_found": len(queued_jobs),
        "application_results": application_results,
        "approved_outreach_users": approved_users,
        "outreach_results": outreach_results,
    }


def run_worker_loop(
    *,
    user_id: Optional[str] = None,
    poll_interval_seconds: int = 30,
    max_iterations: Optional[int] = None,
    headless: bool = False,
    wait_for_auth: bool = True,
    pause_for_confirmation: bool = False,
    dry_run: bool = False,
) -> None:
    """Continuously poll Supabase for QUEUED jobs and APPROVED_TO_SEND outreach emails."""
    iteration = 0
    while max_iterations is None or iteration < max_iterations:
        iteration += 1
        summary = run_worker_cycle(
            user_id=user_id,
            headless=headless,
            wait_for_auth=wait_for_auth,
            pause_for_confirmation=pause_for_confirmation,
            dry_run=dry_run,
        )
        print(json.dumps({"iteration": iteration, **summary}, indent=2))
        if max_iterations is not None and iteration >= max_iterations:
            break
        time.sleep(poll_interval_seconds)


def _build_cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Multi-user headed Playwright & Gmail outreach worker.")
    parser.add_argument("--user-id", default=None, help="Optional filter for a single user UUID")
    parser.add_argument("--once", action="store_true", help="Run a single poll cycle and exit")
    parser.add_argument("--poll-interval", type=int, default=30, help="Seconds between poll cycles")
    parser.add_argument("--no-wait-auth", action="store_true", help="Return AUTH_REQUIRED immediately without waiting")
    parser.add_argument("--pause-confirm", action="store_true", help="Pause for Enter on READY_TO_SUBMIT")
    parser.add_argument("--dry-run", action="store_true", help="Inspect forms without updating Supabase")
    return parser


if __name__ == "__main__":
    args = _build_cli().parse_args()
    run_worker_loop(
        user_id=args.user_id,
        poll_interval_seconds=args.poll_interval,
        max_iterations=1 if args.once else None,
        headless=False,  # Invariant #8: worker MUST run Playwright in headed mode.
        wait_for_auth=not args.no_wait_auth,
        pause_for_confirmation=args.pause_confirm,
        dry_run=args.dry_run,
    )
