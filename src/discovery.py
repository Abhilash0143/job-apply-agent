"""Multi-source job discovery, 15-day freshness filter, and Gemini eligibility classifier."""

from __future__ import annotations

import argparse
import email.utils
import json
import math
import re
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Optional

import requests
from bs4 import BeautifulSoup
from google import genai
from google.genai import types

from src.config import (
    DATA_DIR,
    CandidateProfile,
    JobEvaluation,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
)
from src.db import (
    canonicalize_url,
    compute_job_fingerprint,
    expire_stale_shortlisted_jobs,
    get_candidate_profile,
    get_supabase_client,
    is_direct_ats_url,
    is_within_freshness_window,
    parse_utc_datetime,
    upsert_job_deduped,
)

_HTTP_HEADERS = {
    "User-Agent": "JobApplyAgent/1.0 (+https://github.com/job-apply-agent)",
    "Accept": "application/json, application/xml, text/xml;q=0.9, */*;q=0.8",
}

_CLASSIFICATION_SYSTEM_INSTRUCTION = """You are a technical job-fit and India/global-remote eligibility evaluator.
Evaluate the job posting against the candidate profile and return a strict JSON evaluation.

Eligibility rules for a candidate based in India:
- INDIA_ONSITE_HYBRID: Role is located in an Indian city (e.g., Bengaluru, Hyderabad, Pune, Mumbai, Delhi NCR, Chennai, India) for onsite or hybrid work. eligible_from_india = true.
- INDIA_REMOTE: Role is remote specifically within India or APAC/India timezones. eligible_from_india = true.
- GLOBAL_REMOTE_CONTRACT: Role is worldwide / work-from-anywhere remote or async global remote contractor without country restriction excluding India. eligible_from_india = true.
- VISA_RELOCATION: Role explicitly offers visa sponsorship / relocation support for international candidates. eligible_from_india = true.
- INELIGIBLE: Role requires existing work authorization in another country (e.g., US/UK/EU/Canada/Australia only, no sponsorship, local residency required, security clearance) or onsite outside India with no relocation. eligible_from_india = false.

Scoring rules:
- fit_score is 0 to 100 based on overlap between candidate skills, role domain, and years of experience.
- Experience alignment is critical: if candidate has <= 2.5 years of experience, favor fresher, entry-level, 0-2 years, junior, associate, and SDE-1 roles; heavily penalize (fit_score <= 35) roles requiring 4+ years or Senior/Staff/Principal/Lead/Manager/Director seniority.
- Only list matched_skills that actually appear in the candidate profile.
- Set recommended_for_shortlist = true only if eligible_from_india is true and fit_score >= 60.
"""


class GeminiRateLimiter:
    """Enforces at least GEMINI_CALL_DELAY_SECONDS between consecutive Gemini API calls."""

    def __init__(self, min_interval_seconds: Optional[float] = None) -> None:
        self.min_interval = (
            min_interval_seconds
            if min_interval_seconds is not None
            else get_settings().gemini_call_delay_seconds
        )
        self._last_call_monotonic: Optional[float] = None

    def wait(self) -> None:
        if self._last_call_monotonic is not None and self.min_interval > 0:
            elapsed = time.monotonic() - self._last_call_monotonic
            remaining = self.min_interval - elapsed
            if remaining > 0:
                time.sleep(remaining)
        self._last_call_monotonic = time.monotonic()


def load_target_companies(path: Optional[Path] = None) -> dict[str, list[str]]:
    """Load curated ATS company slugs from data/target_companies.json."""
    target_path = path or (DATA_DIR / "target_companies.json")
    with target_path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    return {str(k): [str(slug).strip() for slug in v if str(slug).strip()] for k, v in data.items()}


def load_search_queries(path: Optional[Path] = None) -> dict[str, Any]:
    """Load base role, location, and country-lock rules from data/search_queries.json."""
    target_path = path or (DATA_DIR / "search_queries.json")
    with target_path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def html_to_text(raw_html: Optional[str]) -> str:
    """Strip HTML tags and normalize whitespace cleanly."""
    if not raw_html:
        return ""
    soup = BeautifulSoup(raw_html, "html.parser")
    text = soup.get_text(separator=" ")
    return " ".join(text.split())


def parse_posted_datetime(value: Any) -> Optional[datetime]:
    """Parse ISO strings, epoch timestamps (s/ms), RFC-2822 dates, or date objects to UTC."""
    if value is None:
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    if isinstance(value, datetime):
        return parse_utc_datetime(value)
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e12:  # epoch milliseconds (e.g., Lever createdAt)
            ts /= 1000.0
        return datetime.fromtimestamp(ts, tz=timezone.utc)

    raw = str(value).strip()
    if not raw or raw.lower() in {"nan", "none", "nat"}:
        return None

    try:
        return parse_utc_datetime(raw)
    except ValueError:
        pass

    try:
        dt = email.utils.parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def contains_country_lock(
    location: Optional[str],
    description: Optional[str],
    lock_phrases: list[str],
) -> Optional[str]:
    """Return the matched country-lock phrase if the job restricts India eligibility."""
    haystack = f"{location or ''} \n {description or ''}".lower()
    for phrase in lock_phrases:
        normalized = phrase.strip().lower()
        if normalized and normalized in haystack:
            return phrase
    return None


def _matches_query(job: dict[str, Any], search_term: Optional[str]) -> bool:
    """Case-insensitive keyword filter for broad remote feeds."""
    if not search_term:
        return True
    tokens = [tok for tok in search_term.lower().split() if len(tok) > 1]
    if not tokens:
        return True
    haystack = f"{job.get('title', '')} {job.get('description', '')}".lower()
    return all(tok in haystack for tok in tokens)


# ============================================================================
# ATS Feed Fetchers (Greenhouse, Lever, Ashby, Workable, SmartRecruiters)
# ============================================================================


def fetch_greenhouse_jobs(slug: str, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch open jobs from a company's public Greenhouse board API."""
    url = f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs?content=true"
    resp = requests.get(url, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        job_url = item.get("absolute_url")
        posted_at = parse_posted_datetime(item.get("first_published") or item.get("updated_at"))
        results.append(
            {
                "title": (item.get("title") or "").strip(),
                "company": slug.replace("-", " ").title(),
                "location": (item.get("location") or {}).get("name"),
                "description": html_to_text(item.get("content")),
                "canonical_url": job_url,
                "apply_url": job_url,
                "source": "greenhouse",
                "source_tier": "ats",
                "is_direct_ats": True,
                "posted_at": posted_at,
            }
        )
    return results


def fetch_lever_jobs(slug: str, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch open jobs from a company's public Lever postings API."""
    url = f"https://api.lever.co/v0/postings/{slug}?mode=json"
    resp = requests.get(url, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    items = resp.json()
    if not isinstance(items, list):
        return []

    results: list[dict[str, Any]] = []
    for item in items:
        categories = item.get("categories") or {}
        location = categories.get("location")
        if not location and isinstance(categories.get("allLocations"), list):
            location = ", ".join(categories["allLocations"])
        desc = item.get("descriptionPlain") or html_to_text(item.get("description"))
        hosted_url = item.get("hostedUrl")
        apply_url = item.get("applyUrl") or hosted_url
        results.append(
            {
                "title": (item.get("text") or "").strip(),
                "company": slug.replace("-", " ").title(),
                "location": location,
                "description": desc,
                "canonical_url": hosted_url,
                "apply_url": apply_url,
                "source": "lever",
                "source_tier": "ats",
                "is_direct_ats": True,
                "posted_at": parse_posted_datetime(item.get("createdAt")),
            }
        )
    return results


def fetch_ashby_jobs(slug: str, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch open jobs from a company's public Ashby posting API."""
    url = f"https://api.ashbyhq.com/posting-api/job-board/{slug}"
    resp = requests.get(url, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        job_url = item.get("jobUrl")
        apply_url = item.get("applyUrl") or job_url
        desc = item.get("descriptionPlain") or html_to_text(item.get("descriptionHtml"))
        location = item.get("location")
        if item.get("isRemote") and location and "remote" not in location.lower():
            location = f"{location} (Remote)"
        elif item.get("isRemote") and not location:
            location = "Remote"
        results.append(
            {
                "title": (item.get("title") or "").strip(),
                "company": slug.replace("-", " ").title(),
                "location": location,
                "description": desc,
                "canonical_url": job_url,
                "apply_url": apply_url,
                "source": "ashby",
                "source_tier": "ats",
                "is_direct_ats": True,
                "posted_at": parse_posted_datetime(item.get("publishedAt")),
            }
        )
    return results


def fetch_workable_jobs(slug: str, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch open jobs from a company's public Workable widget API."""
    url = f"https://apply.workable.com/api/v1/widget/accounts/{slug}"
    resp = requests.get(url, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        loc_parts = [p for p in (item.get("city"), item.get("state"), item.get("country")) if p]
        location = ", ".join(loc_parts) if loc_parts else None
        if item.get("telecommuting"):
            location = f"{location} (Remote)" if location else "Remote"
        job_url = item.get("url") or item.get("shortlink")
        results.append(
            {
                "title": (item.get("title") or "").strip(),
                "company": slug.replace("-", " ").title(),
                "location": location,
                "description": html_to_text(item.get("description")) or (item.get("department") or ""),
                "canonical_url": job_url,
                "apply_url": job_url,
                "source": "workable",
                "source_tier": "ats",
                "is_direct_ats": True,
                "posted_at": parse_posted_datetime(item.get("published_on")),
            }
        )
    return results


def fetch_smartrecruiters_jobs(slug: str, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch open jobs from a company's public SmartRecruiters postings API."""
    url = f"https://api.smartrecruiters.com/v1/companies/{slug}/postings?limit=100"
    resp = requests.get(url, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("content", []):
        loc = item.get("location") or {}
        loc_parts = [p for p in (loc.get("city"), loc.get("region"), loc.get("country")) if p]
        location = ", ".join(loc_parts) if loc_parts else None
        if loc.get("remote"):
            location = f"{location} (Remote)" if location else "Remote"
        posting_id = item.get("id")
        job_url = f"https://jobs.smartrecruiters.com/{slug}/{posting_id}" if posting_id else item.get("ref")
        company_name = (item.get("company") or {}).get("name") or slug.replace("-", " ").title()
        results.append(
            {
                "title": (item.get("name") or "").strip(),
                "company": company_name,
                "location": location,
                "description": (item.get("department") or {}).get("label") or "",
                "canonical_url": job_url,
                "apply_url": job_url,
                "source": "smartrecruiters",
                "source_tier": "ats",
                "is_direct_ats": True,
                "posted_at": parse_posted_datetime(item.get("releasedDate")),
            }
        )
    return results


_ATS_FETCHERS = {
    "greenhouse": fetch_greenhouse_jobs,
    "lever": fetch_lever_jobs,
    "ashby": fetch_ashby_jobs,
    "workable": fetch_workable_jobs,
    "smartrecruiters": fetch_smartrecruiters_jobs,
}


def fetch_ats_jobs(
    companies_by_ats: dict[str, list[str]],
    *,
    company_filter: Optional[set[str]] = None,
    max_companies: Optional[int] = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Fetch jobs across ATS boards; returns (jobs, errors)."""
    jobs: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    processed = 0

    for ats_name, slugs in companies_by_ats.items():
        fetcher = _ATS_FETCHERS.get(ats_name)
        if not fetcher:
            continue
        for slug in slugs:
            if company_filter and slug.lower() not in company_filter:
                continue
            if max_companies is not None and processed >= max_companies:
                return jobs, errors
            processed += 1
            try:
                jobs.extend(fetcher(slug))
            except Exception as exc:
                errors.append({"source": f"{ats_name}:{slug}", "error": str(exc)})
    return jobs, errors


# ============================================================================
# python-jobspy & Remote RSS/JSON Feed Fetchers
# ============================================================================


def fetch_jobspy_jobs(
    search_term: str,
    *,
    location: Optional[str] = None,
    is_remote: bool = False,
    sites: Optional[list[str]] = None,
    results_wanted: int = 15,
    hours_old: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Query job boards via python-jobspy enforcing hours_old=360 (15 days)."""
    from jobspy import scrape_jobs

    settings = get_settings()
    effective_hours = hours_old if hours_old is not None else settings.max_job_age_hours
    target_sites = sites or ["linkedin", "indeed", "naukri", "google"]

    kwargs: dict[str, Any] = {
        "site_name": target_sites,
        "search_term": search_term,
        "results_wanted": results_wanted,
        "hours_old": effective_hours,
        "is_remote": is_remote,
        "verbose": 0,
    }
    if location:
        kwargs["location"] = location
        if any(tok in location.lower() for tok in ("india", "bengaluru", "hyderabad", "pune", "mumbai", "delhi", "chennai")):
            kwargs["country_indeed"] = "India"

    df = scrape_jobs(**kwargs)
    if df is None or df.empty:
        return []

    results: list[dict[str, Any]] = []
    for row in df.to_dict(orient="records"):
        direct_url = row.get("job_url_direct")
        board_url = row.get("job_url")
        chosen_url = direct_url if (isinstance(direct_url, str) and direct_url.strip()) else board_url
        if not isinstance(chosen_url, str) or not chosen_url.strip():
            chosen_url = None
        site_name = str(row.get("site") or "jobspy").lower()
        loc_val = row.get("location")
        loc_str = str(loc_val).strip() if isinstance(loc_val, str) and loc_val.strip() else None
        if row.get("is_remote") is True and loc_str and "remote" not in loc_str.lower():
            loc_str = f"{loc_str} (Remote)"
        elif row.get("is_remote") is True and not loc_str:
            loc_str = "Remote"

        desc_val = row.get("description")
        desc_str = str(desc_val).strip() if isinstance(desc_val, str) else ""

        results.append(
            {
                "title": str(row.get("title") or "").strip(),
                "company": str(row.get("company") or "").strip(),
                "location": loc_str,
                "description": desc_str,
                "canonical_url": chosen_url,
                "apply_url": chosen_url,
                "source": f"jobspy_{site_name}",
                "source_tier": "ats" if is_direct_ats_url(chosen_url) else "aggregator",
                "is_direct_ats": is_direct_ats_url(chosen_url),
                "posted_at": parse_posted_datetime(row.get("date_posted")),
            }
        )
    return results


def fetch_remotive_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch remote jobs from Remotive's public JSON API."""
    params = {"search": search_term} if search_term else {}
    resp = requests.get("https://remotive.com/api/remote-jobs", params=params, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        job_url = item.get("url")
        results.append(
            {
                "title": (item.get("title") or "").strip(),
                "company": (item.get("company_name") or "").strip(),
                "location": item.get("candidate_required_location") or "Remote",
                "description": html_to_text(item.get("description")),
                "canonical_url": job_url,
                "apply_url": job_url,
                "source": "remotive",
                "source_tier": "remote_feed",
                "is_direct_ats": is_direct_ats_url(job_url),
                "posted_at": parse_posted_datetime(item.get("publication_date")),
            }
        )
    return results


def fetch_remoteok_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch remote jobs from RemoteOK's public JSON API."""
    resp = requests.get("https://remoteok.com/api", headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    items = resp.json()
    if not isinstance(items, list):
        return []

    results: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict) or not item.get("position"):
            continue
        job_url = item.get("apply_url") or item.get("url")
        entry = {
            "title": (item.get("position") or "").strip(),
            "company": (item.get("company") or "").strip(),
            "location": item.get("location") or "Worldwide Remote",
            "description": html_to_text(item.get("description")),
            "canonical_url": job_url,
            "apply_url": job_url,
            "source": "remoteok",
            "source_tier": "remote_feed",
            "is_direct_ats": is_direct_ats_url(job_url),
            "posted_at": parse_posted_datetime(item.get("date")),
        }
        if _matches_query(entry, search_term):
            results.append(entry)
    return results


def fetch_weworkremotely_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch remote jobs from WeWorkRemotely's public RSS feed."""
    resp = requests.get("https://weworkremotely.com/remote-jobs.rss", headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    root = ET.fromstring(resp.content)

    results: list[dict[str, Any]] = []
    for item in root.findall("./channel/item"):
        raw_title = (item.findtext("title") or "").strip()
        if ":" in raw_title:
            company, title = [part.strip() for part in raw_title.split(":", 1)]
        else:
            company, title = "Unknown", raw_title
        link = (item.findtext("link") or "").strip() or None
        region = (item.findtext("region") or "").strip() or "Remote"
        desc = html_to_text(item.findtext("description"))
        entry = {
            "title": title,
            "company": company,
            "location": region,
            "description": desc,
            "canonical_url": link,
            "apply_url": link,
            "source": "weworkremotely",
            "source_tier": "remote_feed",
            "is_direct_ats": is_direct_ats_url(link),
            "posted_at": parse_posted_datetime(item.findtext("pubDate")),
        }
        if _matches_query(entry, search_term):
            results.append(entry)
    return results


def fetch_arbeitnow_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch remote & global tech jobs from Arbeitnow's public JSON API."""
    resp = requests.get("https://www.arbeitnow.com/api/job-board-api", headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("data", []):
        job_url = item.get("url")
        loc = item.get("location") or ("Remote" if item.get("remote") else None)
        if item.get("remote") and loc and "remote" not in loc.lower():
            loc = f"{loc} (Remote)"
        entry = {
            "title": (item.get("title") or "").strip(),
            "company": (item.get("company_name") or "").strip(),
            "location": loc,
            "description": html_to_text(item.get("description")),
            "canonical_url": job_url,
            "apply_url": job_url,
            "source": "arbeitnow",
            "source_tier": "remote_feed",
            "is_direct_ats": is_direct_ats_url(job_url),
            "posted_at": parse_posted_datetime(item.get("created_at")),
        }
        if _matches_query(entry, search_term):
            results.append(entry)
    return results


def fetch_jobicy_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch worldwide remote engineering jobs from Jobicy's public JSON API."""
    params: dict[str, Any] = {"count": 50, "industry": "engineering"}
    if search_term:
        params["tag"] = search_term
    resp = requests.get("https://jobicy.com/api/v2/remote-jobs", params=params, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        job_url = item.get("url")
        entry = {
            "title": html_to_text(item.get("jobTitle")).strip(),
            "company": html_to_text(item.get("companyName")).strip(),
            "location": item.get("jobGeo") or "Anywhere / Remote",
            "description": html_to_text(item.get("jobDescription") or item.get("jobExcerpt")),
            "canonical_url": job_url,
            "apply_url": job_url,
            "source": "jobicy",
            "source_tier": "remote_feed",
            "is_direct_ats": is_direct_ats_url(job_url),
            "posted_at": parse_posted_datetime(item.get("pubDate")),
        }
        if _matches_query(entry, search_term):
            results.append(entry)
    return results


def fetch_himalayas_jobs(search_term: Optional[str] = None, timeout: int = 15) -> list[dict[str, Any]]:
    """Fetch remote jobs from Himalayas' public JSON API."""
    resp = requests.get("https://himalayas.app/jobs/api", params={"limit": 50}, headers=_HTTP_HEADERS, timeout=timeout)
    resp.raise_for_status()
    payload = resp.json()

    results: list[dict[str, Any]] = []
    for item in payload.get("jobs", []):
        job_url = item.get("applicationLink") or item.get("guid")
        restrictions = item.get("locationRestrictions") or []
        loc = ", ".join(str(r) for r in restrictions if r) if isinstance(restrictions, list) and restrictions else "Worldwide Remote"
        entry = {
            "title": (item.get("title") or "").strip(),
            "company": (item.get("companyName") or "").strip(),
            "location": loc,
            "description": html_to_text(item.get("description") or item.get("excerpt")),
            "canonical_url": job_url,
            "apply_url": job_url,
            "source": "himalayas",
            "source_tier": "remote_feed",
            "is_direct_ats": is_direct_ats_url(job_url),
            "posted_at": parse_posted_datetime(item.get("pubDate")),
        }
        if _matches_query(entry, search_term):
            results.append(entry)
    return results


def fetch_remote_feed_jobs(
    search_term: Optional[str] = None,
    feeds: Optional[list[str]] = None,
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Fetch remote jobs across Remotive, RemoteOK, WeWorkRemotely, Arbeitnow, Jobicy, Himalayas."""
    feed_map = {
        "remotive": fetch_remotive_jobs,
        "remoteok": fetch_remoteok_jobs,
        "weworkremotely": fetch_weworkremotely_jobs,
        "arbeitnow": fetch_arbeitnow_jobs,
        "jobicy": fetch_jobicy_jobs,
        "himalayas": fetch_himalayas_jobs,
    }
    selected = feeds or list(feed_map.keys())
    jobs: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    for name in selected:
        fetcher = feed_map.get(name)
        if not fetcher:
            continue
        try:
            jobs.extend(fetcher(search_term=search_term))
        except Exception as exc:
            errors.append({"source": name, "error": str(exc)})
    return jobs, errors


# ============================================================================
# Filtering, In-Memory Cross-Board Dedup & Gemini Classification
# ============================================================================


_INDIA_LOCATION_MARKERS = (
    "india",
    "bengaluru",
    "bangalore",
    "hyderabad",
    "pune",
    "mumbai",
    "delhi",
    "ncr",
    "gurgaon",
    "gurugram",
    "noida",
    "chennai",
    "kolkata",
    "kochi",
)

_REMOTE_LOCATION_MARKERS = ("remote", "anywhere", "worldwide", "global", "apac")

_NON_TECH_TITLE_MARKERS = (
    "events manager",
    "communications manager",
    "public relations",
    "fraud investigator",
    "account executive",
    "business development",
    "sales representative",
    "sales director",
    "sales engineer",
    "head of sales",
    "renewals manager",
    "recruiter",
    "talent acquisition",
    "counsel",
    "attorney",
    "payroll",
    "accountant",
    "customer success",
    "customer support",
    "technical support",
    "support engineer",
    "security grc",
    "product lead",
    "product manager",
    "project manager",
    "scrum master",
    "solutions architect",
    "field engineer",
    "deployment strategist",
    "technical enablement",
    "avp",
)

_DEV_TITLE_KEYWORDS = (
    "software",
    "developer",
    "engineer",
    "frontend",
    "front-end",
    "front end",
    "full stack",
    "fullstack",
    "full-stack",
    "backend",
    "back-end",
    "back end",
    "web ",
    "react",
    "vue",
    "node",
    "typescript",
    "javascript",
    "python",
    "java ",
    "sde",
    "swe",
    "programmer",
    "intern",
    "trainee",
    "associate",
)

_SENIOR_TITLE_MARKERS = (
    "senior",
    "sr.",
    "sr ",
    "staff ",
    "principal",
    "director",
    "vp ",
    "vice president",
    "head of",
    "lead ",
    "tech lead",
    "manager",
    "architect",
    " ii",
    " iii",
    " iv",
)

_ENTRY_FRIENDLY_MARKERS = (
    "fresher",
    "entry level",
    "entry-level",
    "junior",
    "jr.",
    "associate",
    "graduate",
    "trainee",
    "intern",
    "sde-1",
    "sde 1",
    "0-1",
    "0-2",
    "0 - 2",
    "1-2",
    "1 - 2",
    "0 to 2",
    "1 to 2",
)

_HIGH_EXP_RE = re.compile(
    r"(?:minimum|at\s+least|requires?|with)?\s*(\d+)\s*(?:\+|to|-)\s*(\d+)?\s*(?:years|yrs)\b",
    re.IGNORECASE,
)


def _profile_to_dict(profile: CandidateProfile | dict[str, Any] | None) -> dict[str, Any]:
    if profile is None:
        return {}
    if isinstance(profile, CandidateProfile):
        return profile.model_dump(mode="json")
    return dict(profile)


def derive_search_queries_for_profile(
    profile: CandidateProfile | dict[str, Any] | None,
    queries_cfg: dict[str, Any],
    *,
    max_queries: int = 4,
) -> list[str]:
    """Derive targeted role search queries from candidate target_roles, headline, and skills."""
    p = _profile_to_dict(profile)
    queries: list[str] = []

    for role in p.get("target_roles") or []:
        cleaned = str(role).strip()
        if cleaned and cleaned not in queries:
            queries.append(cleaned)

    headline = str(p.get("headline") or "").strip()
    if headline:
        for part in re.split(r"[|/,]+", headline):
            part_clean = part.strip()
            if 3 <= len(part_clean) <= 40 and part_clean not in queries:
                queries.append(part_clean)

    skills_lower = {str(s).lower() for s in (p.get("skills") or [])}
    years = p.get("years_of_experience")
    if years is not None and float(years) <= 2.5:
        for role in (
            "Junior Software Engineer",
            "Associate Software Engineer",
            "Full Stack Developer",
            "Frontend Developer",
            "Software Engineer Fresher",
        ):
            if role not in queries:
                queries.append(role)

    if any("react" in s for s in skills_lower) and "React Developer" not in queries:
        queries.append("React Developer")
    if any("node" in s for s in skills_lower) and "Node.js Developer" not in queries:
        queries.append("Node.js Developer")

    for default_role in queries_cfg.get("default_roles") or ["Software Engineer"]:
        if default_role not in queries:
            queries.append(default_role)

    return queries[:max_queries]


def is_india_or_remote_location(job: dict[str, Any]) -> bool:
    """Keep India locations, global/remote roles, or remote feeds; drop non-India onsite cities."""
    if job.get("source_tier") == "remote_feed":
        return True
    loc = (job.get("location") or "").lower().strip()
    if not loc:
        return True
    if any(marker in loc for marker in _INDIA_LOCATION_MARKERS):
        return True
    if any(marker in loc for marker in _REMOTE_LOCATION_MARKERS):
        return True
    desc = (job.get("description") or "").lower()
    if "relocation" in desc or "visa sponsorship" in desc:
        return True
    return False


def matches_profile_role_and_experience(
    job: dict[str, Any],
    profile: CandidateProfile | dict[str, Any] | None,
) -> bool:
    """Strictly filter out non-dev roles and postings exceeding candidate seniority/experience."""
    p = _profile_to_dict(profile)
    title = (job.get("title") or "").lower()
    desc = (job.get("description") or "").lower()

    profile_blob = f"{p.get('headline') or ''} {' '.join(p.get('target_roles') or [])}".lower()
    for bad in _NON_TECH_TITLE_MARKERS:
        if bad in title and bad not in profile_blob:
            return False

    if profile_blob and any(tok in profile_blob for tok in ("software", "developer", "engineer", "full-stack", "full stack", "frontend")):
        if not any(kw in title for kw in _DEV_TITLE_KEYWORDS):
            return False

    years = p.get("years_of_experience")
    if years is not None:
        max_acceptable_min_years = float(years) + 0.5  # e.g., 2 yrs -> accepts up to 2+ yrs / 0-2 yrs
        if float(years) <= 2.5 and any(tok in title for tok in _SENIOR_TITLE_MARKERS):
            return False

        for match in _HIGH_EXP_RE.finditer(f"{title} {desc[:2500]}"):
            min_req = int(match.group(1))
            if min_req > max_acceptable_min_years and min_req <= 20:
                return False

    return True


def pre_score_job(
    job: dict[str, Any],
    profile: CandidateProfile | dict[str, Any] | None,
) -> int:
    """Fast local relevance score (0-100) for ranking candidates prior to Gemini."""
    p = _profile_to_dict(profile)
    title = (job.get("title") or "").lower()
    loc = (job.get("location") or "").lower()
    desc = (job.get("description") or "").lower()
    haystack = f"{title} {desc[:3000]}"

    score = 0
    skills = [str(s).strip().lower() for s in (p.get("skills") or []) if str(s).strip()]
    matched_skills = 0
    for skill in skills:
        core = skill.removesuffix(".js").strip()
        if skill in haystack or (len(core) >= 3 and core in haystack):
            matched_skills += 1
    score += min(45, matched_skills * 7)

    role_keywords = (
        "software engineer",
        "full stack",
        "fullstack",
        "full-stack",
        "frontend",
        "front-end",
        "front end",
        "web developer",
        "backend",
        "react",
        "node",
        "typescript",
        "javascript",
        "python",
        "sde",
        "developer",
    )
    if any(kw in title for kw in role_keywords):
        score += 25

    years = p.get("years_of_experience")
    if years is not None and float(years) <= 2.5:
        if any(tok in f"{title} {desc[:1200]}" for tok in _ENTRY_FRIENDLY_MARKERS):
            score += 18

    if any(m in loc for m in _INDIA_LOCATION_MARKERS):
        score += 12
    elif any(m in loc for m in _REMOTE_LOCATION_MARKERS):
        score += 8

    return min(100, score)


def filter_and_sort_candidates(
    raw_jobs: list[dict[str, Any]],
    country_lock_phrases: list[str],
    *,
    max_age_days: Optional[int] = None,
    search_query_filter: Optional[str] = None,
    profile: CandidateProfile | dict[str, Any] | None = None,
    enforce_location_and_role_prefilter: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """Enforce 15-day freshness, strip country locks, dedup (ATS priority), and sort newest-first."""
    days = max_age_days if max_age_days is not None else get_settings().max_job_age_days
    now_utc = datetime.now(timezone.utc)

    stats = {
        "total_fetched": len(raw_jobs),
        "dropped_missing_fields": 0,
        "dropped_stale_or_no_date": 0,
        "dropped_country_lock": 0,
        "dropped_non_india_onsite": 0,
        "dropped_role_or_experience_mismatch": 0,
        "dropped_query_mismatch": 0,
        "dropped_duplicates": 0,
        "kept_for_evaluation": 0,
    }

    dedup_by_fp: dict[str, dict[str, Any]] = {}
    url_to_fp: dict[str, str] = {}

    for raw in raw_jobs:
        title = (raw.get("title") or "").strip()
        company = (raw.get("company") or "").strip()
        if not title or not company:
            stats["dropped_missing_fields"] += 1
            continue

        posted_dt = parse_posted_datetime(raw.get("posted_at"))
        if not is_within_freshness_window(posted_dt, max_age_days=days, now=now_utc):
            stats["dropped_stale_or_no_date"] += 1
            continue

        if search_query_filter and raw.get("source_tier") == "ats":
            if not _matches_query(raw, search_query_filter):
                stats["dropped_query_mismatch"] += 1
                continue

        if contains_country_lock(raw.get("location"), raw.get("description"), country_lock_phrases):
            stats["dropped_country_lock"] += 1
            continue

        if enforce_location_and_role_prefilter:
            if not is_india_or_remote_location(raw):
                stats["dropped_non_india_onsite"] += 1
                continue
            if not matches_profile_role_and_experience(raw, profile):
                stats["dropped_role_or_experience_mismatch"] += 1
                continue

        canon_url = canonicalize_url(raw.get("canonical_url") or raw.get("apply_url"))
        apply_url = canonicalize_url(raw.get("apply_url")) or canon_url
        fp = compute_job_fingerprint(company=company, title=title, location=raw.get("location"))

        normalized = {
            **raw,
            "title": title,
            "company": company,
            "canonical_url": canon_url,
            "apply_url": apply_url,
            "job_fingerprint": fp,
            "posted_at": posted_dt.isoformat(),
            "_posted_dt": posted_dt,
            "_pre_score": pre_score_job(raw, profile) if profile else 0,
            "is_direct_ats": bool(raw.get("is_direct_ats") or is_direct_ats_url(canon_url)),
        }

        existing_fp = fp if fp in dedup_by_fp else (url_to_fp.get(canon_url) if canon_url else None)
        if existing_fp and existing_fp in dedup_by_fp:
            stats["dropped_duplicates"] += 1
            existing = dedup_by_fp[existing_fp]
            if normalized["is_direct_ats"] and not existing["is_direct_ats"]:
                dedup_by_fp[existing_fp] = normalized
            elif len(normalized.get("description") or "") > len(existing.get("description") or ""):
                existing["description"] = normalized["description"]
            continue

        dedup_by_fp[fp] = normalized
        if canon_url:
            url_to_fp[canon_url] = fp

    kept = sorted(
        dedup_by_fp.values(),
        key=lambda j: (j["_pre_score"], j["_posted_dt"]),
        reverse=True,
    )
    for item in kept:
        item.pop("_posted_dt", None)
        item.pop("_pre_score", None)
    stats["kept_for_evaluation"] = len(kept)
    return kept, stats


def heuristic_evaluate_job(
    job: dict[str, Any],
    profile: CandidateProfile | dict[str, Any],
    lock_phrases: Optional[list[str]] = None,
) -> JobEvaluation:
    """Deterministic keyword/location fallback classifier when Gemini is temporarily unavailable."""
    profile_dict = (
        profile.model_dump(mode="json") if isinstance(profile, CandidateProfile) else dict(profile)
    )
    loc = (job.get("location") or "").lower()
    desc = (job.get("description") or "").lower()
    title = (job.get("title") or "").lower()
    haystack = f"{title} {loc} {desc}"

    if lock_phrases and contains_country_lock(job.get("location"), job.get("description"), lock_phrases):
        return JobEvaluation(
            eligible_from_india=False,
            work_model_tag="INELIGIBLE",
            fit_score=0,
            fit_reasoning="Heuristic fallback: matched country-lock phrase.",
            recommended_for_shortlist=False,
        )

    india_cities = ("india", "bengaluru", "bangalore", "hyderabad", "pune", "mumbai", "delhi", "gurgaon", "gurugram", "noida", "chennai")
    remote_markers = ("anywhere", "worldwide", "global", "remote", "apac")

    if any(c in loc for c in india_cities):
        work_tag = "INDIA_REMOTE" if "remote" in loc else "INDIA_ONSITE_HYBRID"
        eligible = True
    elif any(r in loc for r in remote_markers) or job.get("source_tier") == "remote_feed":
        work_tag = "GLOBAL_REMOTE_CONTRACT"
        eligible = True
    elif "visa" in desc or "relocation" in desc:
        work_tag = "VISA_RELOCATION"
        eligible = True
    else:
        work_tag = "INELIGIBLE"
        eligible = False

    skills = [str(s).strip() for s in profile_dict.get("skills", []) if str(s).strip()]
    matched = [s for s in skills if s.lower() in haystack]
    missing = [s for s in skills[:10] if s not in matched]
    score = 0
    if eligible:
        ratio = len(matched) / max(1, min(len(skills), 8))
        score = min(95, max(45, int(45 + ratio * 50)))

    return JobEvaluation(
        eligible_from_india=eligible,
        work_model_tag=work_tag,  # type: ignore[arg-type]
        fit_score=score,
        fit_reasoning=f"Heuristic fallback evaluation ({len(matched)} matched skills).",
        matched_skills=matched[:12],
        missing_skills=missing[:6],
        recommended_for_shortlist=eligible and score >= get_settings().min_match_score,
    )


def classify_job_for_candidate(
    job: dict[str, Any],
    profile: CandidateProfile | dict[str, Any],
    *,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
    rate_limiter: Optional[GeminiRateLimiter] = None,
    max_retries: int = 2,
) -> JobEvaluation:
    """Classify India/global-remote eligibility and job fit using Gemini structured output."""
    settings = get_settings()
    if client is None:
        client = create_gemini_client()

    profile_dict = (
        profile.model_dump(mode="json") if isinstance(profile, CandidateProfile) else dict(profile)
    )
    compact_profile = {
        "headline": profile_dict.get("headline"),
        "location": profile_dict.get("location"),
        "years_of_experience": profile_dict.get("years_of_experience"),
        "skills": profile_dict.get("skills", [])[:40],
        "target_roles": profile_dict.get("target_roles", []),
        "experience_titles": [
            f"{e.get('title', '')} at {e.get('company', '')}"
            for e in profile_dict.get("experience", [])[:5]
        ],
    }

    description_excerpt = (job.get("description") or "")[:4000]
    prompt = (
        f"Candidate Profile:\n{json.dumps(compact_profile, ensure_ascii=False)}\n\n"
        f"Job Posting:\n"
        f"- Title: {job.get('title')}\n"
        f"- Company: {job.get('company')}\n"
        f"- Location: {job.get('location') or 'Unspecified'}\n"
        f"- Source: {job.get('source')}\n"
        f"- URL: {job.get('canonical_url') or ''}\n"
        f"- Description:\n{description_excerpt}"
    )

    if rate_limiter is not None:
        rate_limiter.wait()

    response = generate_content_with_retry(
        client,
        model=model or settings.gemini_lite_model,
        fallback_model=settings.gemini_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            system_instruction=_CLASSIFICATION_SYSTEM_INSTRUCTION,
            temperature=0.0,
            response_mime_type="application/json",
            response_schema=JobEvaluation,
        ),
        max_retries=max_retries,
    )
    if getattr(response, "parsed", None) is not None:
        if isinstance(response.parsed, JobEvaluation):
            return response.parsed
        return JobEvaluation.model_validate(response.parsed)
    if not response.text:
        raise RuntimeError("Gemini returned an empty JobEvaluation response.")
    return JobEvaluation.model_validate_json(response.text)


def run_discovery(
    *,
    user_id: Optional[str] = None,
    profile: Optional[CandidateProfile | dict[str, Any]] = None,
    company_slugs: Optional[list[str]] = None,
    max_companies: Optional[int] = None,
    search_query: Optional[str] = None,
    include_ats: bool = True,
    include_jobspy: bool = True,
    include_remote_feeds: bool = True,
    jobspy_sites: Optional[list[str]] = None,
    max_gemini_evaluations: Optional[int] = 35,
    shortlist_threshold: Optional[int] = None,
    allow_heuristic_fallback: bool = True,
    dry_run: bool = False,
    gemini_client: Optional[genai.Client] = None,
) -> dict[str, Any]:
    """Execute multi-source discovery, freshness filtering, and Gemini evaluation."""
    settings = get_settings()
    effective_threshold = shortlist_threshold if shortlist_threshold is not None else settings.min_match_score
    queries_cfg = load_search_queries()
    companies_cfg = load_target_companies()

    if profile is None and user_id and not dry_run:
        row = get_candidate_profile(user_id)
        profile = (row or {}).get("profile_json") or {}
    elif profile is None:
        profile = CandidateProfile(
            location="Bengaluru, India",
            skills=["Python", "FastAPI", "PostgreSQL", "TypeScript", "React"],
            target_roles=["Software Engineer", "Backend Engineer"],
        )

    search_queries = (
        [search_query]
        if search_query
        else derive_search_queries_for_profile(profile, queries_cfg, max_queries=4)
    )
    effective_query = search_queries[0]
    lock_phrases = queries_cfg.get("country_lock_phrases") or []
    raw_jobs: list[dict[str, Any]] = []
    fetch_errors: list[dict[str, str]] = []

    if include_ats:
        filter_set = {s.strip().lower() for s in company_slugs} if company_slugs else None
        ats_jobs, ats_errors = fetch_ats_jobs(
            companies_cfg,
            company_filter=filter_set,
            max_companies=max_companies,
        )
        raw_jobs.extend(ats_jobs)
        fetch_errors.extend(ats_errors)

    if include_jobspy:
        sites = jobspy_sites or queries_cfg.get("jobspy_sites") or ["indeed", "naukri"]
        india_locs = queries_cfg.get("india_locations") or ["Bengaluru, India"]
        for q in search_queries:
            try:
                raw_jobs.extend(
                    fetch_jobspy_jobs(
                        q,
                        location=india_locs[0],
                        is_remote=False,
                        sites=sites,
                        results_wanted=20,
                        hours_old=settings.max_job_age_hours,
                    )
                )
            except Exception as exc:
                fetch_errors.append({"source": f"jobspy_india:{q}", "error": str(exc)})

        for q in search_queries[:2]:
            try:
                raw_jobs.extend(
                    fetch_jobspy_jobs(
                        q,
                        location="Remote",
                        is_remote=True,
                        sites=sites,
                        results_wanted=15,
                        hours_old=settings.max_job_age_hours,
                    )
                )
            except Exception as exc:
                fetch_errors.append({"source": f"jobspy_remote:{q}", "error": str(exc)})

    if include_remote_feeds:
        feeds = (queries_cfg.get("international_remote") or {}).get("remote_feeds")
        remote_jobs, remote_errors = fetch_remote_feed_jobs(search_term=search_query, feeds=feeds)
        raw_jobs.extend(remote_jobs)
        fetch_errors.extend(remote_errors)

    candidates, stats = filter_and_sort_candidates(
        raw_jobs,
        lock_phrases,
        max_age_days=settings.max_job_age_days,
        search_query_filter=search_query,
        profile=profile,
        enforce_location_and_role_prefilter=True,
    )

    if user_id and not dry_run:
        try:
            sb = get_supabase_client(use_service_role=True)
            existing_rows = (
                sb.table("jobs")
                .select("job_fingerprint")
                .eq("user_id", user_id)
                .execute()
                .data
                or []
            )
            existing_fps = {r["job_fingerprint"] for r in existing_rows if r.get("job_fingerprint")}
            before_count = len(candidates)
            candidates = [c for c in candidates if c.get("job_fingerprint") not in existing_fps]
            stats["skipped_already_in_db"] = before_count - len(candidates)
        except Exception:
            pass

    to_evaluate = candidates[:max_gemini_evaluations] if max_gemini_evaluations else candidates
    limiter = GeminiRateLimiter()
    evaluated_jobs: list[dict[str, Any]] = []
    gemini_errors: list[dict[str, str]] = []
    persisted_count = 0

    for job in to_evaluate:
        evaluation: Optional[JobEvaluation] = None
        try:
            evaluation = classify_job_for_candidate(
                job,
                profile,
                client=gemini_client,
                rate_limiter=limiter,
            )
        except Exception as exc:
            gemini_errors.append(
                {"title": job.get("title", ""), "company": job.get("company", ""), "error": str(exc)}
            )
            if allow_heuristic_fallback:
                evaluation = heuristic_evaluate_job(job, profile, lock_phrases=lock_phrases)

        if evaluation is None:
            continue

        is_eligible = evaluation.eligible_from_india and evaluation.work_model_tag != "INELIGIBLE"
        if not is_eligible:
            status = "INELIGIBLE"
        elif evaluation.recommended_for_shortlist or evaluation.fit_score >= effective_threshold:
            status = "SHORTLISTED"
        else:
            status = "DISCOVERED"

        enriched = {
            **job,
            "eligible_from_india": evaluation.eligible_from_india,
            "work_model_tag": evaluation.work_model_tag,
            "fit_score": evaluation.fit_score,
            "fit_reasoning": evaluation.fit_reasoning,
            "matched_skills": evaluation.matched_skills,
            "missing_skills": evaluation.missing_skills,
            "evaluation_json": evaluation.model_dump(mode="json"),
            "status": status,
        }
        evaluated_jobs.append(enriched)

        if not dry_run and user_id:
            upsert_job_deduped(user_id, enriched)
            persisted_count += 1

    expired_count = 0
    if not dry_run and user_id:
        expired_count = expire_stale_shortlisted_jobs(user_id=user_id)

    return {
        "dry_run": dry_run,
        "search_query": effective_query,
        "stats": stats,
        "fetch_errors": fetch_errors,
        "candidate_jobs": candidates,
        "evaluated_jobs": evaluated_jobs,
        "gemini_errors": gemini_errors,
        "persisted_count": persisted_count,
        "expired_stale_count": expired_count,
    }


def _build_cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Run multi-source job discovery.")
    parser.add_argument("--user-id", help="Supabase user UUID (required when not using --dry-run)")
    parser.add_argument("--companies", nargs="*", help="Optional subset of ATS company slugs")
    parser.add_argument("--max-companies", type=int, default=None, help="Limit ATS companies queried")
    parser.add_argument("--search-query", default=None, help="Single role search query override")
    parser.add_argument("--max-eval", type=int, default=10, help="Max jobs to send to Gemini")
    parser.add_argument("--skip-jobspy", action="store_true", help="Skip python-jobspy queries")
    parser.add_argument("--skip-remote-feeds", action="store_true", help="Skip Remotive/RemoteOK/WWR")
    parser.add_argument("--dry-run", action="store_true", help="Run without writing to Supabase")
    return parser


if __name__ == "__main__":
    args = _build_cli().parse_args()
    summary = run_discovery(
        user_id=args.user_id,
        company_slugs=args.companies,
        max_companies=args.max_companies,
        search_query=args.search_query,
        include_jobspy=not args.skip_jobspy,
        include_remote_feeds=not args.skip_remote_feeds,
        max_gemini_evaluations=args.max_eval,
        dry_run=args.dry_run,
    )
    print(json.dumps({
        "dry_run": summary["dry_run"],
        "search_query": summary["search_query"],
        "stats": summary["stats"],
        "fetch_errors": summary["fetch_errors"],
        "evaluated_count": len(summary["evaluated_jobs"]),
        "gemini_errors": summary["gemini_errors"][:3],
        "sample_candidates": [
            {
                "title": j["title"],
                "company": j["company"],
                "location": j["location"],
                "source": j["source"],
                "posted_at": j["posted_at"],
                "canonical_url": j["canonical_url"],
            }
            for j in summary["candidate_jobs"][:5]
        ],
    }, indent=2))
