"""Hiring manager/recruiter contact discovery, grounded 100-word drafter, and per-user Gmail handler."""

from __future__ import annotations

import base64
import re
from datetime import datetime, timedelta, timezone
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Optional

import requests
from bs4 import BeautifulSoup
from google import genai
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.genai import types
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from pydantic import BaseModel

from src.config import (
    CandidateProfile,
    OutreachDraft,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
)
from src.db import (
    get_candidate_profile,
    get_oauth_refresh_token,
    get_supabase_client,
    log_application_event,
)

GMAIL_COMPOSE_SCOPE = "https://www.googleapis.com/auth/gmail.compose"
_TOKEN_URI = "https://oauth2.googleapis.com/token"

_EMAIL_RE = re.compile(r"\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b")
_IGNORED_EMAIL_PREFIXES = (
    "noreply@",
    "no-reply@",
    "donotreply@",
    "do-not-reply@",
    "support@",
    "help@",
    "privacy@",
    "legal@",
    "security@",
    "abuse@",
    "press@",
    "media@",
    "billing@",
    "unsubscribe@",
)
_RECRUITING_PREFIXES = ("talent", "recruit", "hiring", "careers", "jobs", "hr", "people")

_CONTACT_NAME_RE = re.compile(
    r"(?:Hiring Manager|Recruiter|Talent Partner|Contact|Reach out to)\s*[:\-]\s*"
    r"([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})",
)

_OUTREACH_SYSTEM_INSTRUCTION = """You are a concise, zero-fabrication technical job outreach writer.
Write a short, personalized cold outreach email from the candidate to a hiring manager or recruiter.

Strict rules:
1. Keep the email body strictly <= 100 words (ideally 75-95 words).
2. Reference ONLY real experience, skills, projects, and metrics present in CandidateProfile JSON.
3. Reference ONLY real role/company facts from the target job posting.
4. NEVER invent mutual connections, referrals, or unverified achievements.
5. Keep the tone direct, respectful, and specific, mentioning the attached tailored resume.
"""


class HiringContact(BaseModel):
    """Discovered hiring manager or recruiter contact metadata."""

    recipient_name: Optional[str] = None
    recipient_title: Optional[str] = None
    recipient_email: Optional[str] = None
    contact_source: str = "none_found"


def _get_gemini_client(api_key: Optional[str] = None) -> genai.Client:
    return create_gemini_client(api_key=api_key)


def _rank_email(email_addr: str) -> tuple[int, str]:
    lowered = email_addr.lower()
    local = lowered.split("@", 1)[0]
    if any(prefix in local for prefix in _RECRUITING_PREFIXES):
        return (1, lowered)
    return (0, lowered)  # Named personal emails rank highest (0)


def discover_hiring_contact(
    job: dict[str, Any],
    *,
    fetch_apply_url: bool = False,
    timeout: int = 10,
) -> HiringContact:
    """Discover explicit recruiter/hiring manager emails and names without fabricating contacts."""
    text_sources: list[tuple[str, str]] = [
        ("job_description", job.get("description") or ""),
    ]

    apply_url = (job.get("apply_url") or job.get("canonical_url") or "").strip()
    if fetch_apply_url and apply_url.startswith(("http://", "https://")):
        try:
            resp = requests.get(
                apply_url,
                headers={"User-Agent": "JobApplyAgent/1.0"},
                timeout=timeout,
            )
            if resp.ok and resp.text:
                soup = BeautifulSoup(resp.text, "html.parser")
                mailto_links = [
                    a.get("href", "").replace("mailto:", "").split("?")[0].strip()
                    for a in soup.find_all("a", href=True)
                    if a["href"].lower().startswith("mailto:")
                ]
                page_text = " ".join(soup.get_text(separator=" ").split())
                text_sources.append(("apply_page", f"{' '.join(mailto_links)} {page_text}"))
        except requests.RequestException:
            pass

    discovered_emails: list[tuple[str, str]] = []
    discovered_name: Optional[str] = None
    name_source: Optional[str] = None

    for source_label, blob in text_sources:
        if not blob:
            continue
        for match in _EMAIL_RE.findall(blob):
            lowered = match.lower()
            if any(lowered.startswith(prefix) for prefix in _IGNORED_EMAIL_PREFIXES):
                continue
            if lowered.endswith((".png", ".jpg", ".jpeg", ".svg", ".webp")):
                continue
            discovered_emails.append((source_label, match))

        if not discovered_name:
            name_match = _CONTACT_NAME_RE.search(blob)
            if name_match:
                discovered_name = name_match.group(1).strip()
                name_source = source_label

    if discovered_emails:
        best_source, best_email = min(discovered_emails, key=lambda item: _rank_email(item[1]))
        is_team_alias = any(p in best_email.split("@", 1)[0].lower() for p in _RECRUITING_PREFIXES)
        return HiringContact(
            recipient_name=discovered_name,
            recipient_title="Recruiting Team" if is_team_alias else "Hiring Contact",
            recipient_email=best_email,
            contact_source=best_source,
        )

    if discovered_name:
        return HiringContact(
            recipient_name=discovered_name,
            recipient_title="Hiring Contact",
            recipient_email=None,
            contact_source=name_source or "job_description",
        )

    return HiringContact()


def draft_outreach_email(
    profile: CandidateProfile | dict[str, Any],
    job: dict[str, Any],
    *,
    contact: Optional[HiringContact] = None,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> OutreachDraft:
    """Draft a grounded <=100-word outreach email via Gemini structured output."""
    settings = get_settings()
    gemini_client = client or _get_gemini_client()
    profile_obj = (
        profile
        if isinstance(profile, CandidateProfile)
        else CandidateProfile.model_validate(profile)
    )

    recipient_hint = (
        f"Recipient Name: {contact.recipient_name or 'Hiring Team'}\n"
        f"Recipient Title: {contact.recipient_title or 'Hiring Manager / Recruiter'}"
        if contact
        else "Recipient: Hiring Team"
    )

    compact_profile = {
        "full_name": profile_obj.full_name,
        "headline": profile_obj.headline,
        "location": profile_obj.location,
        "skills": profile_obj.skills[:20],
        "experience": [e.model_dump(mode="json") for e in profile_obj.experience[:3]],
        "projects": [p.model_dump(mode="json") for p in profile_obj.projects[:2]],
        "linkedin_url": profile_obj.linkedin_url,
        "github_url": profile_obj.github_url,
    }

    prompt = (
        f"Candidate Profile:\n{compact_profile}\n\n"
        f"Target Job:\n"
        f"- Title: {job.get('title', '')}\n"
        f"- Company: {job.get('company', '')}\n"
        f"- Location: {job.get('location') or ''}\n"
        f"- Description Excerpt:\n{(job.get('description') or '')[:3000]}\n\n"
        f"{recipient_hint}\n\n"
        "Generate a concise subject line and an outreach email body (strictly <= 100 words)."
    )

    response = generate_content_with_retry(
        gemini_client,
        model=model or settings.gemini_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            system_instruction=_OUTREACH_SYSTEM_INSTRUCTION,
            temperature=0.2,
            response_mime_type="application/json",
            response_schema=OutreachDraft,
        ),
    )
    if getattr(response, "parsed", None) is not None:
        if isinstance(response.parsed, OutreachDraft):
            return response.parsed
        return OutreachDraft.model_validate(response.parsed)
    if not response.text:
        raise RuntimeError("Gemini returned an empty OutreachDraft response.")
    return OutreachDraft.model_validate_json(response.text)


# ============================================================================
# Per-User Gmail API Authentication, Draft Creation & Approved Send
# ============================================================================


def build_gmail_credentials_for_user(
    user_id: str,
    *,
    client: Any = None,
) -> Credentials:
    """Build per-user Google OAuth Credentials from Fernet-encrypted refresh token."""
    settings = get_settings()
    if not settings.google_client_id or not settings.google_client_secret:
        raise RuntimeError("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured.")

    refresh_token = get_oauth_refresh_token(user_id, provider="google", client=client)
    if not refresh_token:
        raise RuntimeError(
            f"No encrypted Google OAuth refresh token found in user_integrations for user {user_id}."
        )

    creds = Credentials(
        token=None,
        refresh_token=refresh_token,
        token_uri=_TOKEN_URI,
        client_id=settings.google_client_id,
        client_secret=settings.google_client_secret,
        scopes=[GMAIL_COMPOSE_SCOPE],
    )
    creds.refresh(GoogleAuthRequest())
    return creds


def build_gmail_service_for_user(user_id: str, *, client: Any = None):
    """Return an authenticated Gmail API v1 client for a specific user_id."""
    creds = build_gmail_credentials_for_user(user_id, client=client)
    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def build_mime_message(
    *,
    subject: str,
    body: str,
    to_email: Optional[str] = None,
    attachment_bytes: Optional[bytes] = None,
    attachment_filename: str = "resume.pdf",
) -> str:
    """Build a base64url-encoded RFC 2822 MIME message (with optional PDF attachment)."""
    msg = MIMEMultipart()
    if to_email:
        msg["To"] = to_email
    msg["Subject"] = subject
    msg.attach(MIMEText(body, "plain", "utf-8"))

    if attachment_bytes:
        part = MIMEApplication(attachment_bytes, _subtype="pdf")
        part.add_header("Content-Disposition", "attachment", filename=attachment_filename)
        msg.attach(part)

    return base64.urlsafe_b64encode(msg.as_bytes()).decode("ascii")


def count_sent_outreach_today(user_id: str, *, client: Any = None) -> int:
    """Count outreach emails sent by user_id in the current UTC 24-hour day."""
    sb = client or get_supabase_client(use_service_role=True)
    day_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    day_end = day_start + timedelta(days=1)
    res = (
        sb.table("outreach_emails")
        .select("id", count="exact")
        .eq("user_id", user_id)
        .eq("status", "SENT")
        .gte("sent_at", day_start.isoformat())
        .lt("sent_at", day_end.isoformat())
        .execute()
    )
    if getattr(res, "count", None) is not None:
        return int(res.count)
    return len(res.data or [])


def create_outreach_draft(
    user_id: str,
    job_id: str,
    *,
    attach_pdf: bool = True,
    fetch_apply_url: bool = False,
    dry_run: bool = False,
    gemini_client: Optional[genai.Client] = None,
    gmail_service: Any = None,
) -> dict[str, Any]:
    """Discover contact, draft grounded <=100-word email, create Gmail Draft, save DRAFTED row."""
    sb = get_supabase_client(use_service_role=True)
    profile_row = get_candidate_profile(user_id, client=sb)
    if not profile_row or not profile_row.get("profile_json"):
        raise ValueError(f"No candidate_profiles.profile_json found for user {user_id}.")

    job_res = (
        sb.table("jobs")
        .select("*")
        .eq("id", job_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    if not job_res.data:
        raise ValueError(f"Job {job_id} not found for user {user_id}.")
    job = job_res.data[0]

    contact = discover_hiring_contact(job, fetch_apply_url=fetch_apply_url)
    profile = CandidateProfile.model_validate(profile_row["profile_json"])
    draft = draft_outreach_email(profile, job, contact=contact, client=gemini_client)

    tailored_resume_id: Optional[str] = None
    pdf_bytes: Optional[bytes] = None
    attachment_name = "resume.pdf"
    tr_res = (
        sb.table("tailored_resumes")
        .select("id,storage_path")
        .eq("user_id", user_id)
        .eq("job_id", job_id)
        .limit(1)
        .execute()
    )
    if tr_res.data:
        tailored_resume_id = tr_res.data[0].get("id")
        storage_path = tr_res.data[0].get("storage_path")
        if attach_pdf and storage_path and not dry_run:
            try:
                pdf_bytes = sb.storage.from_(get_settings().resumes_bucket).download(storage_path)
                safe_name = (profile.full_name or "Candidate").replace(" ", "_")
                attachment_name = f"{safe_name}_Resume.pdf"
            except Exception:
                pdf_bytes = None

    gmail_draft_id: Optional[str] = None
    db_record: Optional[dict[str, Any]] = None

    if not dry_run:
        service = gmail_service or build_gmail_service_for_user(user_id, client=sb)
        raw_mime = build_mime_message(
            subject=draft.subject,
            body=draft.body,
            to_email=contact.recipient_email,
            attachment_bytes=pdf_bytes,
            attachment_filename=attachment_name,
        )
        gmail_resp = (
            service.users()
            .drafts()
            .create(userId="me", body={"message": {"raw": raw_mime}})
            .execute()
        )
        gmail_draft_id = gmail_resp.get("id")

        payload = {
            "user_id": user_id,
            "job_id": job_id,
            "tailored_resume_id": tailored_resume_id,
            "recipient_name": contact.recipient_name,
            "recipient_title": contact.recipient_title,
            "recipient_email": contact.recipient_email,
            "contact_source": contact.contact_source,
            "subject": draft.subject,
            "body": draft.body,
            "gmail_draft_id": gmail_draft_id,
            "status": "DRAFTED",
        }
        ins_res = sb.table("outreach_emails").insert(payload).execute()
        db_record = ins_res.data[0] if ins_res.data else payload
        log_application_event(
            user_id=user_id,
            job_id=job_id,
            action="OUTREACH_DRAFTED",
            status="DRAFTED",
            details={"gmail_draft_id": gmail_draft_id, "recipient_email": contact.recipient_email},
            client=sb,
        )

    return {
        "dry_run": dry_run,
        "contact": contact.model_dump(mode="json"),
        "draft": draft.model_dump(mode="json"),
        "gmail_draft_id": gmail_draft_id,
        "db_record": db_record,
    }


def send_approved_outreach(
    user_id: str,
    *,
    dry_run: bool = False,
    gmail_service: Any = None,
) -> dict[str, Any]:
    """Send ONLY human-approved (APPROVED_TO_SEND) outreach emails within DAILY_OUTREACH_CAP."""
    settings = get_settings()
    sb = get_supabase_client(use_service_role=True)

    sent_today = count_sent_outreach_today(user_id, client=sb)
    remaining_cap = max(0, settings.daily_outreach_cap - sent_today)
    if remaining_cap == 0:
        return {
            "sent_count": 0,
            "skipped_cap": True,
            "daily_cap": settings.daily_outreach_cap,
            "sent_today": sent_today,
        }

    approved_res = (
        sb.table("outreach_emails")
        .select("*")
        .eq("user_id", user_id)
        .eq("status", "APPROVED_TO_SEND")
        .order("created_at", desc=False)
        .limit(remaining_cap)
        .execute()
    )
    rows = approved_res.data or []
    if not rows:
        return {"sent_count": 0, "skipped_cap": False, "rows_found": 0}

    service = None if dry_run else (gmail_service or build_gmail_service_for_user(user_id, client=sb))
    sent_ids: list[str] = []
    errors: list[dict[str, str]] = []

    for row in rows:
        row_id = row["id"]
        recipient_email = (row.get("recipient_email") or "").strip()
        if not recipient_email:
            errors.append({"id": row_id, "error": "Missing recipient_email."})
            if not dry_run:
                sb.table("outreach_emails").update(
                    {"status": "FAILED", "error_message": "Missing recipient_email."}
                ).eq("id", row_id).eq("user_id", user_id).execute()
            continue

        if dry_run:
            sent_ids.append(row_id)
            continue

        try:
            draft_id = row.get("gmail_draft_id")
            if draft_id:
                send_resp = (
                    service.users()
                    .drafts()
                    .send(userId="me", body={"id": draft_id})
                    .execute()
                )
            else:
                raw_mime = build_mime_message(
                    subject=row["subject"],
                    body=row["body"],
                    to_email=recipient_email,
                )
                send_resp = (
                    service.users()
                    .messages()
                    .send(userId="me", body={"raw": raw_mime})
                    .execute()
                )

            message_id = send_resp.get("id")
            sb.table("outreach_emails").update(
                {
                    "status": "SENT",
                    "gmail_message_id": message_id,
                    "sent_at": datetime.now(timezone.utc).isoformat(),
                    "error_message": None,
                }
            ).eq("id", row_id).eq("user_id", user_id).execute()
            log_application_event(
                user_id=user_id,
                job_id=row.get("job_id"),
                action="OUTREACH_SENT",
                status="SENT",
                details={"gmail_message_id": message_id, "recipient_email": recipient_email},
                client=sb,
            )
            sent_ids.append(row_id)
        except Exception as exc:
            errors.append({"id": row_id, "error": str(exc)})
            sb.table("outreach_emails").update(
                {"status": "FAILED", "error_message": str(exc)}
            ).eq("id", row_id).eq("user_id", user_id).execute()

    return {
        "dry_run": dry_run,
        "sent_count": len(sent_ids),
        "sent_ids": sent_ids,
        "errors": errors,
    }
