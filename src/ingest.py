"""3-tier cascading mobile job ingestion (URL -> Pasted Text -> Multimodal Screenshots)."""

from __future__ import annotations

import argparse
import json
import mimetypes
import re
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import requests
from bs4 import BeautifulSoup
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from src.config import (
    ParsedJobIngestion,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
)
from src.db import canonicalize_url, is_direct_ats_url, upsert_job_deduped

_ALLOWED_IMAGE_MIME_TYPES = {
    "image/png",
    "image/jpeg",
    "image/webp",
}

_BLOCKED_STATUS_CODES = {401, 403, 429}

_LOGIN_REDIRECT_MARKERS = (
    "/login",
    "/signin",
    "/sign-in",
    "/authwall",
    "/uas/login",
    "/nlogin",
    "accounts.google.com",
    "/checkpoint/",
)

_HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

_INGEST_SYSTEM_INSTRUCTION = """You are a strict job-posting extraction engine.
Extract structured job details from the provided job posting content (HTML text, pasted JD text, or 1-3 mobile screenshots).

Strict rules:
1. Extract ONLY facts visible in the input. Never invent company names, job titles, locations, URLs, or requirements.
2. If a field is not visible, set it to null.
3. Classify India / global-remote eligibility accurately:
   - INDIA_ONSITE_HYBRID: Onsite or hybrid role in an Indian city (Bengaluru, Hyderabad, Pune, Mumbai, Delhi NCR, Chennai, India). eligible_from_india = true.
   - INDIA_REMOTE: Remote specifically within India or APAC/India timezones. eligible_from_india = true.
   - GLOBAL_REMOTE_CONTRACT: Worldwide / work-from-anywhere remote role without country exclusions against India. eligible_from_india = true.
   - VISA_RELOCATION: Explicitly offers international visa sponsorship or relocation. eligible_from_india = true.
   - INELIGIBLE: Country-locked outside India (e.g., US only, UK only, EU residents only, US Citizen/Green Card, no sponsorship) or onsite outside India with no relocation. eligible_from_india = false.
"""


class IngestionResult(BaseModel):
    """Structured result returned by Tier 1/2/3 ingestion."""

    status: str  # "INGESTED" | "FALLBACK_REQUIRED"
    tier: str  # "tier1_url" | "tier2_text" | "tier3_vision"
    saved_url: Optional[str] = None
    reason: Optional[str] = None
    parsed_job: Optional[ParsedJobIngestion] = None
    db_record: Optional[dict[str, Any]] = None
    extracted_char_count: Optional[int] = None
    next_tiers: list[str] = Field(default_factory=list)


def _get_gemini_client(api_key: Optional[str] = None) -> genai.Client:
    return create_gemini_client(api_key=api_key)


def _extract_clean_html_text(html: str) -> str:
    soup = BeautifulSoup(html, "html.parser")
    for tag in soup(["script", "style", "noscript", "svg", "iframe"]):
        tag.decompose()
    text = soup.get_text(separator=" ")
    return " ".join(text.split())


def _is_login_redirect(url: str) -> bool:
    lowered = url.lower()
    return any(marker in lowered for marker in _LOGIN_REDIRECT_MARKERS)


def _parse_with_gemini(
    contents: list[types.Part | str],
    *,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> ParsedJobIngestion:
    settings = get_settings()
    gemini_client = client or _get_gemini_client()
    response = generate_content_with_retry(
        gemini_client,
        model=model or settings.gemini_model,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=_INGEST_SYSTEM_INSTRUCTION,
            temperature=0.0,
            response_mime_type="application/json",
            response_schema=ParsedJobIngestion,
        ),
        max_total_seconds=25.0,
    )
    if getattr(response, "parsed", None) is not None:
        if isinstance(response.parsed, ParsedJobIngestion):
            return response.parsed
        return ParsedJobIngestion.model_validate(response.parsed)
    if not response.text:
        raise RuntimeError("Gemini returned an empty response during job ingestion.")
    return ParsedJobIngestion.model_validate_json(response.text)


def _classify_location_tag(location: Optional[str], description: Optional[str]) -> tuple[bool, str]:
    blob = f"{location or ''} {description or ''}".lower()
    india_cities = ("india", "bengaluru", "bangalore", "hyderabad", "pune", "mumbai", "delhi", "ncr", "chennai", "noida", "gurugram", "gurgaon")
    locked = ("us only", "u.s. only", "united states only", "uk only", "eu residents only", "us citizen or green card")
    if any(p in blob for p in locked):
        return False, "INELIGIBLE"
    if any(c in (location or "").lower() for c in india_cities):
        return True, ("INDIA_REMOTE" if "remote" in (location or "").lower() else "INDIA_ONSITE_HYBRID")
    if any(r in (location or "").lower() for r in ("remote", "worldwide", "anywhere", "global")):
        return True, "GLOBAL_REMOTE_CONTRACT"
    if any(c in blob for c in india_cities):
        return True, "INDIA_ONSITE_HYBRID"
    return False, "INELIGIBLE"


def _extract_jsonld_job_posting(html: str, saved_url: str) -> Optional[ParsedJobIngestion]:
    """Fast zero-LLM extraction from Schema.org JobPosting JSON-LD if embedded in page HTML."""
    soup = BeautifulSoup(html, "html.parser")
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        raw = (script.string or script.get_text() or "").strip()
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            continue

        candidates = data if isinstance(data, list) else (data.get("@graph", [data]) if isinstance(data, dict) else [])
        for obj in candidates:
            if not isinstance(obj, dict):
                continue
            obj_type = str(obj.get("@type") or "").lower()
            if "jobposting" not in obj_type:
                continue

            title = (obj.get("title") or "").strip()
            org = obj.get("hiringOrganization")
            company = (org.get("name") if isinstance(org, dict) else str(org or "")).strip()
            desc_raw = obj.get("description") or ""
            desc = _extract_clean_html_text(desc_raw) if "<" in desc_raw else " ".join(str(desc_raw).split())

            loc_str: Optional[str] = None
            job_loc = obj.get("jobLocation")
            if isinstance(job_loc, list) and job_loc:
                job_loc = job_loc[0]
            if isinstance(job_loc, dict):
                addr = job_loc.get("address") or {}
                if isinstance(addr, dict):
                    parts = [p for p in (addr.get("addressLocality"), addr.get("addressRegion"), addr.get("addressCountry")) if p]
                    loc_str = ", ".join(str(p) for p in parts) or None
            if str(obj.get("jobLocationType") or "").upper() == "TELECOMMUTE":
                loc_str = f"{loc_str} (Remote)" if loc_str else "Remote"

            if title and company and len(desc) >= 60:
                eligible, tag = _classify_location_tag(loc_str, desc)
                return ParsedJobIngestion(
                    title=title,
                    company=company,
                    location=loc_str,
                    description=desc,
                    apply_url=saved_url,
                    posted_at_text=obj.get("datePosted"),
                    eligible_from_india=eligible,
                    work_model_tag=tag,  # type: ignore[arg-type]
                )
    return None


def _heuristic_parse_text(raw_text: str, saved_url: Optional[str] = None) -> ParsedJobIngestion:
    """Fallback parser when Gemini hits transient 503/504 during Tier 2 pasted JD ingestion."""
    lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
    first_line = lines[0] if lines else ""
    hiring_match = re.search(
        r"^([A-Z][A-Za-z0-9 &.\-]{1,40}?)\s+is\s+(?:hiring|looking\s+for)\s+(?:an?\s+)?([^.\n,]{3,80})",
        first_line,
    )
    if hiring_match:
        company = hiring_match.group(1).strip()
        title = re.split(r"\s+in\s+(?:Bengaluru|Bangalore|Hyderabad|Pune|Mumbai|Delhi|Chennai|India|Remote)\b", hiring_match.group(2), flags=re.I)[0].strip()
    else:
        title = first_line[:90].rstrip(" .:-") or "Software Developer"
        company = "Unknown Company"
        if len(lines) >= 2 and len(lines[1]) <= 60:
            company = lines[1]
        elif saved_url:
            host = urlparse(saved_url).netloc.lower().replace("www.", "")
            slug = host.split(".")[0] if host else ""
            if slug and slug not in {"linkedin", "indeed", "naukri", "apna", "wellfound", "glassdoor"}:
                company = slug.title()

    loc_match = re.search(
        r"\b(Bengaluru|Bangalore|Hyderabad|Pune|Mumbai|Delhi(?:\s+NCR)?|Chennai|Noida|Gurugram|India|Remote)\b",
        raw_text,
        re.IGNORECASE,
    )
    location = loc_match.group(0) if loc_match else None
    eligible, tag = _classify_location_tag(location, raw_text)
    return ParsedJobIngestion(
        title=title,
        company=company,
        location=location,
        description=raw_text[:12000],
        apply_url=canonicalize_url(saved_url) or saved_url,
        eligible_from_india=eligible,
        work_model_tag=tag,  # type: ignore[arg-type]
    )


def _persist_ingested_job(
    user_id: str,
    parsed: ParsedJobIngestion,
    *,
    tier: str,
    saved_url: Optional[str] = None,
) -> dict[str, Any]:
    from datetime import datetime, timezone

    if not parsed.title or not parsed.company:
        raise ValueError("Cannot persist ingested job without both 'title' and 'company'.")

    chosen_url = canonicalize_url(parsed.apply_url or saved_url)
    is_eligible = parsed.eligible_from_india and parsed.work_model_tag != "INELIGIBLE"
    payload: dict[str, Any] = {
        "title": parsed.title.strip(),
        "company": parsed.company.strip(),
        "location": parsed.location,
        "description": parsed.description or "",
        "canonical_url": chosen_url,
        "apply_url": chosen_url,
        "saved_url": canonicalize_url(saved_url) or saved_url,
        "source": f"manual_{tier}",
        "source_tier": tier,
        "is_direct_ats": is_direct_ats_url(chosen_url),
        "posted_at": datetime.now(timezone.utc).isoformat(),
        "eligible_from_india": parsed.eligible_from_india,
        "work_model_tag": parsed.work_model_tag,
        "status": "SHORTLISTED" if is_eligible else "INELIGIBLE",
    }
    return upsert_job_deduped(user_id, payload)


# ============================================================================
# Tier 1: URL Scrape with FALLBACK_REQUIRED Detection
# ============================================================================


def ingest_from_url(
    url: str,
    *,
    user_id: Optional[str] = None,
    dry_run: bool = False,
    timeout: int = 15,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> IngestionResult:
    """Tier 1: Scrape job URL; return FALLBACK_REQUIRED if blocked, login-gated, or <250 chars."""
    clean_url = (url or "").strip()
    if not clean_url:
        raise ValueError("URL must not be empty.")
    parsed_uri = urlparse(clean_url)
    if parsed_uri.scheme not in {"http", "https"} or not parsed_uri.netloc:
        raise ValueError(f"Invalid HTTP/HTTPS URL: {clean_url}")

    saved_url = canonicalize_url(clean_url) or clean_url

    try:
        resp = requests.get(clean_url, headers=_HTTP_HEADERS, timeout=timeout, allow_redirects=True)
    except requests.RequestException as exc:
        return IngestionResult(
            status="FALLBACK_REQUIRED",
            tier="tier1_url",
            saved_url=saved_url,
            reason=f"Network error fetching URL: {exc}",
            next_tiers=["tier2_text", "tier3_vision"],
        )

    if resp.status_code in _BLOCKED_STATUS_CODES or resp.status_code >= 400:
        return IngestionResult(
            status="FALLBACK_REQUIRED",
            tier="tier1_url",
            saved_url=saved_url,
            reason=f"HTTP {resp.status_code} blocked or failed while fetching URL.",
            next_tiers=["tier2_text", "tier3_vision"],
        )

    if _is_login_redirect(resp.url):
        return IngestionResult(
            status="FALLBACK_REQUIRED",
            tier="tier1_url",
            saved_url=saved_url,
            reason=f"Redirected to login/auth wall ({resp.url}).",
            next_tiers=["tier2_text", "tier3_vision"],
        )

    extracted_text = _extract_clean_html_text(resp.text)
    if len(extracted_text) < 250:
        return IngestionResult(
            status="FALLBACK_REQUIRED",
            tier="tier1_url",
            saved_url=saved_url,
            reason=(
                f"Extracted text too short ({len(extracted_text)} chars < 250 minimum; "
                "likely JS-rendered or gated)."
            ),
            extracted_char_count=len(extracted_text),
            next_tiers=["tier2_text", "tier3_vision"],
        )

    parsed_job = _extract_jsonld_job_posting(resp.text, saved_url)
    if parsed_job is None:
        try:
            parsed_job = _parse_with_gemini(
                [
                    f"Source URL: {saved_url}\n\n"
                    f"Extracted Webpage Text:\n{extracted_text[:10000]}\n\n"
                    "Extract the structured job details into JSON."
                ],
                client=client,
                model=model or get_settings().gemini_lite_model,
            )
        except Exception as exc:
            return IngestionResult(
                status="FALLBACK_REQUIRED",
                tier="tier1_url",
                saved_url=saved_url,
                reason=f"Could not extract structured job from URL automatically ({exc}). Paste JD text or upload screenshots.",
                extracted_char_count=len(extracted_text),
                next_tiers=["tier2_text", "tier3_vision"],
            )

    if not parsed_job.title or not parsed_job.company:
        return IngestionResult(
            status="FALLBACK_REQUIRED",
            tier="tier1_url",
            saved_url=saved_url,
            reason="Page did not expose a complete job title and company. Paste JD text or upload screenshots.",
            extracted_char_count=len(extracted_text),
            next_tiers=["tier2_text", "tier3_vision"],
        )

    if not parsed_job.apply_url:
        parsed_job.apply_url = saved_url

    db_record = None
    if not dry_run and user_id:
        db_record = _persist_ingested_job(user_id, parsed_job, tier="tier1_url", saved_url=saved_url)

    return IngestionResult(
        status="INGESTED",
        tier="tier1_url",
        saved_url=saved_url,
        parsed_job=parsed_job,
        db_record=db_record,
        extracted_char_count=len(extracted_text),
    )


# ============================================================================
# Tier 2: Raw Pasted JD Text (>= 100 chars)
# ============================================================================


def ingest_from_text(
    raw_text: str,
    *,
    saved_url: Optional[str] = None,
    user_id: Optional[str] = None,
    dry_run: bool = False,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> IngestionResult:
    """Tier 2: Parse pasted job description text (>= 100 chars) via Gemini."""
    cleaned = (raw_text or "").strip()
    if len(cleaned) < 100:
        raise ValueError(
            f"Pasted job description text is too short ({len(cleaned)} chars; minimum 100 chars required)."
        )

    url_hint = f"Saved URL: {saved_url}\n\n" if saved_url else ""
    try:
        parsed_job = _parse_with_gemini(
            [
                f"{url_hint}Pasted Job Description Text:\n{cleaned[:15000]}\n\n"
                "Extract the structured job details into JSON."
            ],
            client=client,
            model=model or get_settings().gemini_lite_model,
        )
    except Exception as exc:
        msg = str(exc)
        is_transient = any(
            code in msg
            for code in ("503", "504", "429", "UNAVAILABLE", "DEADLINE_EXCEEDED", "RESOURCE_EXHAUSTED", "timed out")
        )
        if not is_transient:
            raise
        parsed_job = _heuristic_parse_text(cleaned, saved_url=saved_url)
    if not parsed_job.apply_url and saved_url:
        parsed_job.apply_url = canonicalize_url(saved_url) or saved_url

    db_record = None
    if not dry_run and user_id:
        db_record = _persist_ingested_job(user_id, parsed_job, tier="tier2_text", saved_url=saved_url)

    return IngestionResult(
        status="INGESTED",
        tier="tier2_text",
        saved_url=canonicalize_url(saved_url) or saved_url,
        parsed_job=parsed_job,
        db_record=db_record,
        extracted_char_count=len(cleaned),
    )


# ============================================================================
# Tier 3: Multimodal Screenshot Extraction (1-3 images via Part.from_bytes)
# ============================================================================


def _normalize_image_mime(mime_type: Optional[str], filename: Optional[str] = None) -> str:
    candidate = (mime_type or "").strip().lower()
    if not candidate and filename:
        guessed, _ = mimetypes.guess_type(filename)
        candidate = (guessed or "").lower()
    if candidate == "image/jpg":
        candidate = "image/jpeg"
    if candidate not in _ALLOWED_IMAGE_MIME_TYPES:
        raise ValueError(
            f"Unsupported screenshot MIME type '{candidate or 'unknown'}'. "
            f"Allowed: {sorted(_ALLOWED_IMAGE_MIME_TYPES)}."
        )
    return candidate


def ingest_from_screenshots(
    screenshots: list[tuple[bytes, str]],
    *,
    saved_url: Optional[str] = None,
    user_id: Optional[str] = None,
    dry_run: bool = False,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> IngestionResult:
    """Tier 3: Extract structured job details from 1-3 uploaded screenshots via Gemini Vision."""
    if not screenshots or len(screenshots) > 3:
        raise ValueError("Tier 3 ingestion requires between 1 and 3 screenshots.")

    parts: list[types.Part | str] = []
    for idx, (img_bytes, mime_or_name) in enumerate(screenshots, start=1):
        if not img_bytes:
            raise ValueError(f"Screenshot #{idx} is empty.")
        if "/" in mime_or_name:
            mime_type = _normalize_image_mime(mime_or_name)
        else:
            mime_type = _normalize_image_mime(None, filename=mime_or_name)
        parts.append(types.Part.from_bytes(data=img_bytes, mime_type=mime_type))

    url_hint = f"Saved URL: {saved_url}\n" if saved_url else ""
    parts.append(
        f"{url_hint}Read these {len(screenshots)} job posting screenshot(s) in order and "
        "extract the structured job details into JSON without fabricating missing fields."
    )

    parsed_job = _parse_with_gemini(
        parts,
        client=client,
        model=model or get_settings().gemini_model,
    )
    if not parsed_job.apply_url and saved_url:
        parsed_job.apply_url = canonicalize_url(saved_url) or saved_url

    db_record = None
    if not dry_run and user_id:
        db_record = _persist_ingested_job(user_id, parsed_job, tier="tier3_vision", saved_url=saved_url)

    return IngestionResult(
        status="INGESTED",
        tier="tier3_vision",
        saved_url=canonicalize_url(saved_url) or saved_url,
        parsed_job=parsed_job,
        db_record=db_record,
    )


def ingest_job(
    *,
    url: Optional[str] = None,
    raw_text: Optional[str] = None,
    screenshots: Optional[list[tuple[bytes, str]]] = None,
    saved_url: Optional[str] = None,
    user_id: Optional[str] = None,
    dry_run: bool = False,
    client: Optional[genai.Client] = None,
) -> IngestionResult:
    """Cascading 3-tier entrypoint: Tier 1 URL -> Tier 2 Text -> Tier 3 Screenshots."""
    effective_saved_url = saved_url or url
    if screenshots:
        return ingest_from_screenshots(
            screenshots,
            saved_url=effective_saved_url,
            user_id=user_id,
            dry_run=dry_run,
            client=client,
        )
    if raw_text:
        return ingest_from_text(
            raw_text,
            saved_url=effective_saved_url,
            user_id=user_id,
            dry_run=dry_run,
            client=client,
        )
    if url:
        return ingest_from_url(
            url,
            user_id=user_id,
            dry_run=dry_run,
            client=client,
        )
    raise ValueError("Provide one of url, raw_text, or screenshots.")


def _build_cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="3-tier mobile job ingestion.")
    parser.add_argument("--url", help="Tier 1 job posting URL")
    parser.add_argument("--text", help="Tier 2 raw job description text")
    parser.add_argument("--text-file", help="Path to a text file for Tier 2 ingestion")
    parser.add_argument("--screenshots", nargs="*", help="1-3 screenshot image paths for Tier 3")
    parser.add_argument("--saved-url", help="Preserved URL when using Tier 2 or Tier 3 fallback")
    parser.add_argument("--user-id", help="Supabase user UUID")
    parser.add_argument("--dry-run", action="store_true", help="Do not write to Supabase")
    return parser


if __name__ == "__main__":
    args = _build_cli().parse_args()
    text_payload = args.text
    if args.text_file:
        text_payload = Path(args.text_file).read_text(encoding="utf-8")

    screenshot_payload: Optional[list[tuple[bytes, str]]] = None
    if args.screenshots:
        screenshot_payload = []
        for img_path_str in args.screenshots:
            img_path = Path(img_path_str)
            guessed_mime, _ = mimetypes.guess_type(img_path.name)
            screenshot_payload.append((img_path.read_bytes(), guessed_mime or img_path.name))

    result = ingest_job(
        url=args.url,
        raw_text=text_payload,
        screenshots=screenshot_payload,
        saved_url=args.saved_url,
        user_id=args.user_id,
        dry_run=args.dry_run,
    )
    print(result.model_dump_json(indent=2))
