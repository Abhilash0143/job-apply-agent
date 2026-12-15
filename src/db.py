"""Supabase PostgreSQL & Storage helpers, Fernet encryption, and job deduplication."""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from cryptography.fernet import Fernet, InvalidToken
from supabase import Client, create_client

from src.config import CandidateProfile, get_settings

_TRACKING_QUERY_PARAMS = {
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "utm_id",
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
    "trk",
    "trkinfo",
    "trackingid",
    "refid",
    "lipi",
    "eBP",
}

_ATS_DOMAINS = (
    "greenhouse.io",
    "lever.co",
    "ashbyhq.com",
    "workable.com",
    "smartrecruiters.com",
    "myworkdayjobs.com",
    "workday.com",
)

_COMPANY_SUFFIX_RE = re.compile(
    r"\b(inc|incorporated|llc|ltd|limited|corp|corporation|pvt|private|llp|gmbh|co)\b\.?",
    re.IGNORECASE,
)


# ============================================================================
# Supabase Clients
# ============================================================================


def get_supabase_client(use_service_role: bool = True) -> Client:
    """Create a Supabase client using service role (backend) or anon key."""
    settings = get_settings()
    if not settings.supabase_url:
        raise RuntimeError("SUPABASE_URL is not configured.")
    key = settings.supabase_service_role_key if use_service_role else settings.supabase_anon_key
    if not key:
        key_name = "SUPABASE_SERVICE_ROLE_KEY" if use_service_role else "SUPABASE_ANON_KEY"
        raise RuntimeError(f"{key_name} is not configured.")
    return create_client(settings.supabase_url, key)


# ============================================================================
# Fernet Encryption Helpers (OAuth Refresh Tokens & Portal Cookies)
# ============================================================================


def generate_encryption_key() -> str:
    """Generate a new URL-safe base64 Fernet encryption key."""
    return Fernet.generate_key().decode("utf-8")


def get_fernet(encryption_key: Optional[str] = None) -> Fernet:
    """Return a Fernet instance configured with TOKEN_ENCRYPTION_KEY."""
    key = (encryption_key or get_settings().token_encryption_key or "").strip()
    if not key:
        raise RuntimeError("TOKEN_ENCRYPTION_KEY is not configured.")
    try:
        return Fernet(key.encode("utf-8"))
    except Exception as exc:
        raise ValueError("TOKEN_ENCRYPTION_KEY is not a valid Fernet key.") from exc


def encrypt_secret(plaintext: str, encryption_key: Optional[str] = None) -> str:
    """Encrypt a plaintext secret string using Fernet."""
    if not plaintext:
        raise ValueError("Cannot encrypt an empty secret.")
    token = get_fernet(encryption_key).encrypt(plaintext.encode("utf-8"))
    return token.decode("utf-8")


def decrypt_secret(ciphertext: str, encryption_key: Optional[str] = None) -> str:
    """Decrypt a Fernet-encrypted string back to plaintext."""
    if not ciphertext:
        raise ValueError("Cannot decrypt an empty ciphertext.")
    try:
        plaintext = get_fernet(encryption_key).decrypt(ciphertext.encode("utf-8"))
        return plaintext.decode("utf-8")
    except InvalidToken as exc:
        raise ValueError("Failed to decrypt secret: invalid token or wrong key.") from exc


def encrypt_json(payload: dict[str, Any], encryption_key: Optional[str] = None) -> str:
    """Serialize a JSON dictionary and encrypt it with Fernet."""
    return encrypt_secret(json.dumps(payload, separators=(",", ":")), encryption_key=encryption_key)


def decrypt_json(ciphertext: str, encryption_key: Optional[str] = None) -> dict[str, Any]:
    """Decrypt a Fernet token and parse it back into a JSON dictionary."""
    raw = decrypt_secret(ciphertext, encryption_key=encryption_key)
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError("Decrypted payload is not a JSON object.")
    return data


# ============================================================================
# Per-User OAuth Refresh Token & Portal Cookie Persistence
# ============================================================================


def save_oauth_refresh_token(
    user_id: str,
    refresh_token: str,
    provider: str = "google",
    provider_email: Optional[str] = None,
    scopes: Optional[list[str]] = None,
    client: Optional[Client] = None,
) -> dict[str, Any]:
    """Encrypt and store a user's OAuth refresh token in user_integrations."""
    sb = client or get_supabase_client(use_service_role=True)
    encrypted_token = encrypt_secret(refresh_token)
    payload: dict[str, Any] = {
        "user_id": user_id,
        "provider": provider,
        "encrypted_refresh_token": encrypted_token,
        "gmail_connected": provider == "google",
        "token_updated_at": datetime.now(timezone.utc).isoformat(),
    }
    if provider_email is not None:
        payload["provider_email"] = provider_email
    if scopes is not None:
        payload["scopes"] = scopes

    res = (
        sb.table("user_integrations")
        .upsert(payload, on_conflict="user_id,provider")
        .execute()
    )
    return res.data[0] if res.data else payload


def get_oauth_refresh_token(
    user_id: str,
    provider: str = "google",
    client: Optional[Client] = None,
) -> Optional[str]:
    """Fetch and decrypt a user's OAuth refresh token from user_integrations."""
    sb = client or get_supabase_client(use_service_role=True)
    res = (
        sb.table("user_integrations")
        .select("encrypted_refresh_token")
        .eq("user_id", user_id)
        .eq("provider", provider)
        .limit(1)
        .execute()
    )
    if not res.data:
        return None
    encrypted = res.data[0].get("encrypted_refresh_token")
    if not encrypted:
        return None
    return decrypt_secret(encrypted)


def save_portal_storage_state(
    user_id: str,
    portal: str,
    storage_state: dict[str, Any],
    is_valid: bool = True,
    client: Optional[Client] = None,
) -> dict[str, Any]:
    """Encrypt and store a user's Playwright storage_state cookies/localStorage."""
    sb = client or get_supabase_client(use_service_role=True)
    encrypted_state = encrypt_json(storage_state)
    payload = {
        "user_id": user_id,
        "portal": portal.strip().lower(),
        "encrypted_storage_state": encrypted_state,
        "is_valid": is_valid,
        "last_verified_at": datetime.now(timezone.utc).isoformat(),
    }
    res = (
        sb.table("portal_sessions")
        .upsert(payload, on_conflict="user_id,portal")
        .execute()
    )
    return res.data[0] if res.data else payload


def get_portal_storage_state(
    user_id: str,
    portal: str,
    require_valid: bool = True,
    client: Optional[Client] = None,
) -> Optional[dict[str, Any]]:
    """Fetch and decrypt a user's Playwright storage_state for a portal."""
    sb = client or get_supabase_client(use_service_role=True)
    query = (
        sb.table("portal_sessions")
        .select("encrypted_storage_state,is_valid")
        .eq("user_id", user_id)
        .eq("portal", portal.strip().lower())
    )
    if require_valid:
        query = query.eq("is_valid", True)
    res = query.limit(1).execute()
    if not res.data:
        return None
    encrypted = res.data[0].get("encrypted_storage_state")
    if not encrypted:
        return None
    return decrypt_json(encrypted)


def invalidate_portal_session(
    user_id: str,
    portal: str,
    client: Optional[Client] = None,
) -> None:
    """Mark a user's portal session as invalid when re-authentication is required."""
    sb = client or get_supabase_client(use_service_role=True)
    (
        sb.table("portal_sessions")
        .update({"is_valid": False})
        .eq("user_id", user_id)
        .eq("portal", portal.strip().lower())
        .execute()
    )


# ============================================================================
# Cross-Board Fingerprint Deduplication & URL Canonicalization
# ============================================================================


def _normalize_segment(value: Optional[str], strip_company_suffixes: bool = False) -> str:
    if not value:
        return ""
    text = value.lower().strip()
    if strip_company_suffixes:
        text = _COMPANY_SUFFIX_RE.sub("", text)
    text = re.sub(r"[^a-z0-9]+", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def compute_job_fingerprint(
    company: str,
    title: str,
    location: Optional[str] = None,
) -> str:
    """Compute normalized_company::normalized_title::normalized_location fingerprint."""
    norm_company = _normalize_segment(company, strip_company_suffixes=True)
    norm_title = _normalize_segment(title)
    norm_location = _normalize_segment(location)
    return f"{norm_company}::{norm_title}::{norm_location}"


def canonicalize_url(url: Optional[str]) -> Optional[str]:
    """Normalize a job URL and strip tracking parameters while keeping job ID params."""
    if not url:
        return None
    raw = url.strip()
    if not raw:
        return None
    parsed = urlparse(raw)
    if not parsed.scheme or not parsed.netloc:
        return raw

    filtered_qs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=False)
        if k.lower() not in _TRACKING_QUERY_PARAMS
    ]
    cleaned_path = parsed.path.rstrip("/") or "/"
    return urlunparse(
        (
            parsed.scheme.lower(),
            parsed.netloc.lower(),
            cleaned_path,
            "",
            urlencode(sorted(filtered_qs)),
            "",
        )
    )


def is_direct_ats_url(url: Optional[str]) -> bool:
    """Return True if the URL points to a direct ATS board rather than an aggregator."""
    if not url:
        return False
    host = urlparse(url.strip()).netloc.lower()
    return any(domain in host for domain in _ATS_DOMAINS)


def upsert_job_deduped(
    user_id: str,
    job_data: dict[str, Any],
    client: Optional[Client] = None,
) -> dict[str, Any]:
    """Insert or merge a job per user_id, prioritizing direct ATS URLs over aggregators."""
    sb = client or get_supabase_client(use_service_role=True)

    company = str(job_data.get("company") or "").strip()
    title = str(job_data.get("title") or "").strip()
    location = job_data.get("location")
    if not company or not title:
        raise ValueError("Job record must include non-empty 'company' and 'title'.")

    canonical_url = canonicalize_url(job_data.get("canonical_url") or job_data.get("apply_url"))
    apply_url = canonicalize_url(job_data.get("apply_url")) or canonical_url
    fingerprint = job_data.get("job_fingerprint") or compute_job_fingerprint(
        company=company,
        title=title,
        location=location,
    )
    incoming_is_ats = bool(
        job_data.get("is_direct_ats")
        or is_direct_ats_url(canonical_url)
        or is_direct_ats_url(apply_url)
    )

    existing: Optional[dict[str, Any]] = None
    fp_res = (
        sb.table("jobs")
        .select("*")
        .eq("user_id", user_id)
        .eq("job_fingerprint", fingerprint)
        .limit(1)
        .execute()
    )
    if fp_res.data:
        existing = fp_res.data[0]
    elif canonical_url:
        url_res = (
            sb.table("jobs")
            .select("*")
            .eq("user_id", user_id)
            .eq("canonical_url", canonical_url)
            .limit(1)
            .execute()
        )
        if url_res.data:
            existing = url_res.data[0]

    if existing is None:
        insert_payload = {
            **job_data,
            "user_id": user_id,
            "company": company,
            "title": title,
            "location": location,
            "canonical_url": canonical_url,
            "apply_url": apply_url,
            "job_fingerprint": fingerprint,
            "is_direct_ats": incoming_is_ats,
        }
        res = sb.table("jobs").insert(insert_payload).execute()
        return res.data[0] if res.data else insert_payload

    # Merge existing record, prioritizing direct ATS metadata over aggregator entries.
    updates: dict[str, Any] = {}
    existing_is_ats = bool(existing.get("is_direct_ats"))

    if incoming_is_ats and not existing_is_ats:
        if canonical_url:
            updates["canonical_url"] = canonical_url
        if apply_url:
            updates["apply_url"] = apply_url
        if job_data.get("source"):
            updates["source"] = job_data["source"]
        if job_data.get("source_tier"):
            updates["source_tier"] = job_data["source_tier"]
        updates["is_direct_ats"] = True
    elif not existing.get("canonical_url") and canonical_url:
        updates["canonical_url"] = canonical_url
        if apply_url and not existing.get("apply_url"):
            updates["apply_url"] = apply_url

    incoming_desc = job_data.get("description") or ""
    existing_desc = existing.get("description") or ""
    if len(incoming_desc) > len(existing_desc):
        updates["description"] = incoming_desc

    if not existing.get("posted_at") and job_data.get("posted_at"):
        updates["posted_at"] = job_data["posted_at"]

    if not updates:
        return existing

    res = (
        sb.table("jobs")
        .update(updates)
        .eq("id", existing["id"])
        .eq("user_id", user_id)
        .execute()
    )
    return res.data[0] if res.data else {**existing, **updates}


# ============================================================================
# 15-Day Freshness Cleanup & Candidate Profile / Storage Helpers
# ============================================================================


def parse_utc_datetime(value: datetime | str | None) -> Optional[datetime]:
    """Parse an ISO-8601 string or datetime into a timezone-aware UTC datetime."""
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        raw = str(value).strip()
        if not raw:
            return None
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def is_within_freshness_window(
    posted_at: datetime | str | None,
    max_age_days: Optional[int] = None,
    now: Optional[datetime] = None,
) -> bool:
    """Return True if posted_at is within the strict MAX_JOB_AGE_DAYS (15d) window."""
    dt = parse_utc_datetime(posted_at)
    if dt is None:
        return False
    days = max_age_days if max_age_days is not None else get_settings().max_job_age_days
    current_utc = now or datetime.now(timezone.utc)
    return dt >= (current_utc - timedelta(days=days))


def expire_stale_shortlisted_jobs(
    user_id: Optional[str] = None,
    max_age_days: Optional[int] = None,
    client: Optional[Client] = None,
) -> int:
    """Mark unapplied DISCOVERED/SHORTLISTED jobs older than 15 days as EXPIRED."""
    sb = client or get_supabase_client(use_service_role=True)
    days = max_age_days if max_age_days is not None else get_settings().max_job_age_days
    cutoff_iso = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()

    query = (
        sb.table("jobs")
        .update({"status": "EXPIRED"})
        .in_("status", ["DISCOVERED", "SHORTLISTED"])
        .lt("posted_at", cutoff_iso)
    )
    if user_id:
        query = query.eq("user_id", user_id)
    res = query.execute()
    return len(res.data or [])


def get_candidate_profile(
    user_id: str,
    client: Optional[Client] = None,
) -> Optional[dict[str, Any]]:
    """Fetch a user's candidate_profiles row."""
    sb = client or get_supabase_client(use_service_role=True)
    res = (
        sb.table("candidate_profiles")
        .select("*")
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    return res.data[0] if res.data else None


def upsert_candidate_profile(
    user_id: str,
    profile: CandidateProfile | dict[str, Any],
    resume_filename: Optional[str] = None,
    resume_storage_path: Optional[str] = None,
    client: Optional[Client] = None,
) -> dict[str, Any]:
    """Save parsed CandidateProfile JSON for a user in candidate_profiles."""
    sb = client or get_supabase_client(use_service_role=True)
    profile_dict = (
        profile.model_dump(mode="json") if isinstance(profile, CandidateProfile) else dict(profile)
    )
    payload: dict[str, Any] = {
        "user_id": user_id,
        "profile_json": profile_dict,
        "parsed_at": datetime.now(timezone.utc).isoformat(),
    }
    if profile_dict.get("full_name"):
        payload["full_name"] = profile_dict["full_name"]
    if profile_dict.get("email"):
        payload["email"] = profile_dict["email"]
    if resume_filename is not None:
        payload["resume_filename"] = resume_filename
    if resume_storage_path is not None:
        payload["resume_storage_path"] = resume_storage_path

    res = (
        sb.table("candidate_profiles")
        .upsert(payload, on_conflict="user_id")
        .execute()
    )
    return res.data[0] if res.data else payload


def upload_user_file(
    user_id: str,
    relative_path: str,
    data: bytes,
    content_type: str = "application/pdf",
    bucket: Optional[str] = None,
    client: Optional[Client] = None,
) -> str:
    """Upload a file into Supabase Storage strictly namespaced under {user_id}/."""
    sb = client or get_supabase_client(use_service_role=True)
    target_bucket = bucket or get_settings().resumes_bucket
    clean_rel = relative_path.lstrip("/").replace("\\", "/")
    storage_path = f"{user_id}/{clean_rel}"

    sb.storage.from_(target_bucket).upload(
        path=storage_path,
        file=data,
        file_options={"content-type": content_type, "upsert": "true"},
    )
    return storage_path


def log_application_event(
    user_id: str,
    action: str,
    status: str,
    job_id: Optional[str] = None,
    details: Optional[dict[str, Any]] = None,
    screenshot_path: Optional[str] = None,
    client: Optional[Client] = None,
) -> dict[str, Any]:
    """Append an audit log entry to application_logs for a user."""
    sb = client or get_supabase_client(use_service_role=True)
    payload: dict[str, Any] = {
        "user_id": user_id,
        "action": action,
        "status": status,
        "details": details or {},
    }
    if job_id is not None:
        payload["job_id"] = job_id
    if screenshot_path is not None:
        payload["screenshot_path"] = screenshot_path
    res = sb.table("application_logs").insert(payload).execute()
    return res.data[0] if res.data else payload
