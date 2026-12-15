"""Weekly ATS company slug auto-discovery and verification script."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any, Optional

import requests
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

from src.config import DATA_DIR, get_settings
from src.discovery import (
    _ATS_FETCHERS,
    _HTTP_HEADERS,
    fetch_remoteok_jobs,
    fetch_remotive_jobs,
    load_target_companies,
)

_ATS_URL_PATTERNS: dict[str, re.Pattern[str]] = {
    "greenhouse": re.compile(r"https?://(?:boards|job-boards)\.greenhouse\.io/([a-z0-9_-]+)", re.I),
    "lever": re.compile(r"https?://jobs\.lever\.co/([a-z0-9_-]+)", re.I),
    "ashby": re.compile(r"https?://jobs\.ashbyhq\.com/([a-z0-9_.-]+)", re.I),
    "workable": re.compile(r"https?://apply\.workable\.com/([a-z0-9_-]+)", re.I),
    "smartrecruiters": re.compile(r"https?://jobs\.smartrecruiters\.com/([a-z0-9_-]+)", re.I),
}

_RESERVED_SLUGS = {
    "jobs",
    "embed",
    "api",
    "v0",
    "v1",
    "posting-api",
    "j",
    "apply",
    "careers",
}


class SuggestedCompanySlugs(BaseModel):
    """Structured Gemini suggestions for additional ATS company slugs."""

    company_names: list[str] = Field(default_factory=list)


def extract_ats_slugs_from_text(text: str) -> dict[str, set[str]]:
    """Extract candidate (ats_provider, slug) pairs from URLs inside text."""
    discovered: dict[str, set[str]] = {ats: set() for ats in _ATS_FETCHERS}
    for ats, pattern in _ATS_URL_PATTERNS.items():
        for match in pattern.findall(text or ""):
            slug = match.strip().lower().strip("/")
            if slug and slug not in _RESERVED_SLUGS and len(slug) >= 2:
                discovered[ats].add(slug)
    return discovered


def company_name_to_slug_candidates(name: str) -> list[str]:
    """Generate probable ATS slug variants from a company display name."""
    cleaned = re.sub(
        r"\b(inc|incorporated|llc|ltd|limited|corp|corporation|pvt|private|technologies|labs|ai)\b\.?",
        "",
        name.lower(),
        flags=re.I,
    )
    tokens = re.findall(r"[a-z0-9]+", cleaned)
    if not tokens:
        return []
    joined = "".join(tokens)
    hyphenated = "-".join(tokens)
    candidates = [joined]
    if hyphenated != joined:
        candidates.append(hyphenated)
    return [c for c in candidates if len(c) >= 2]


def probe_ats_slug(ats_provider: str, slug: str, timeout: int = 8) -> int:
    """Verify an ATS board slug exists and return its open job count (0 if invalid/empty)."""
    fetcher = _ATS_FETCHERS.get(ats_provider)
    if not fetcher:
        return 0
    try:
        jobs = fetcher(slug, timeout=timeout)
        return len(jobs)
    except requests.RequestException:
        return 0
    except Exception:
        return 0


def collect_candidates_from_remote_feeds(limit: int = 80) -> tuple[dict[str, set[str]], list[str]]:
    """Scan Remotive & RemoteOK feeds for embedded ATS links and company names."""
    ats_hits: dict[str, set[str]] = {ats: set() for ats in _ATS_FETCHERS}
    company_names: list[str] = []
    seen_companies: set[str] = set()

    feed_jobs: list[dict[str, Any]] = []
    for fetcher in (fetch_remotive_jobs, fetch_remoteok_jobs):
        try:
            feed_jobs.extend(fetcher()[:limit])
        except Exception:
            continue

    for job in feed_jobs:
        blob = f"{job.get('canonical_url') or ''} {job.get('apply_url') or ''} {job.get('description') or ''}"
        extracted = extract_ats_slugs_from_text(blob)
        for ats, slugs in extracted.items():
            ats_hits[ats].update(slugs)

        company = (job.get("company") or "").strip()
        if company and company.lower() not in seen_companies:
            seen_companies.add(company.lower())
            company_names.append(company)

    return ats_hits, company_names


def suggest_companies_with_gemini(
    existing_slugs: set[str],
    *,
    client: Optional[genai.Client] = None,
) -> list[str]:
    """Optionally ask Gemini for additional India-hiring or global-remote tech companies."""
    settings = get_settings()
    if client is None:
        if not settings.gemini_api_key:
            return []
        client = genai.Client(api_key=settings.gemini_api_key)

    prompt = (
        "List up to 20 well-known software, SaaS, fintech, or AI companies that actively hire "
        "engineers in India (e.g., Bengaluru/Hyderabad/India remote) or worldwide remote, and are NOT "
        f"already in this list: {sorted(existing_slugs)[:80]}"
    )
    response = client.models.generate_content(
        model=settings.gemini_lite_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            temperature=0.2,
            response_mime_type="application/json",
            response_schema=SuggestedCompanySlugs,
        ),
    )
    parsed = getattr(response, "parsed", None)
    if isinstance(parsed, SuggestedCompanySlugs):
        return parsed.company_names
    if response.text:
        return SuggestedCompanySlugs.model_validate_json(response.text).company_names
    return []


def expand_target_companies(
    *,
    target_path: Optional[Path] = None,
    candidate_companies: Optional[list[str]] = None,
    scan_remote_feeds: bool = True,
    use_gemini: bool = False,
    verify_existing: bool = False,
    max_probes: int = 30,
    dry_run: bool = False,
) -> dict[str, Any]:
    """Discover and verify new ATS slugs, optionally updating data/target_companies.json."""
    cfg_path = target_path or (DATA_DIR / "target_companies.json")
    current = load_target_companies(cfg_path)
    existing_by_ats = {ats: set(slugs) for ats, slugs in current.items()}
    all_existing_slugs = {s for slugs in existing_by_ats.values() for s in slugs}

    probed = 0
    added: dict[str, list[str]] = {ats: [] for ats in _ATS_FETCHERS}
    inactive_existing: dict[str, list[str]] = {ats: [] for ats in _ATS_FETCHERS}

    if verify_existing:
        for ats, slugs in current.items():
            for slug in slugs:
                if probe_ats_slug(ats, slug) == 0:
                    inactive_existing.setdefault(ats, []).append(slug)

    direct_hits: dict[str, set[str]] = {ats: set() for ats in _ATS_FETCHERS}
    company_names: list[str] = list(candidate_companies or [])

    if scan_remote_feeds:
        feed_hits, feed_companies = collect_candidates_from_remote_feeds()
        for ats, slugs in feed_hits.items():
            direct_hits[ats].update(slugs)
        company_names.extend(feed_companies)

    if use_gemini:
        try:
            company_names.extend(suggest_companies_with_gemini(all_existing_slugs))
        except Exception:
            pass

    # 1. Verify direct ATS URL slug hits first
    for ats, slugs in direct_hits.items():
        for slug in sorted(slugs):
            if probed >= max_probes:
                break
            if slug in existing_by_ats.get(ats, set()):
                continue
            probed += 1
            if probe_ats_slug(ats, slug) > 0:
                existing_by_ats.setdefault(ats, set()).add(slug)
                added[ats].append(slug)

    # 2. Probe derived slugs from discovered company names
    for name in company_names:
        if probed >= max_probes:
            break
        for slug in company_name_to_slug_candidates(name):
            if probed >= max_probes:
                break
            for ats in ("greenhouse", "lever", "ashby", "workable", "smartrecruiters"):
                if probed >= max_probes:
                    break
                if slug in existing_by_ats.get(ats, set()):
                    continue
                probed += 1
                if probe_ats_slug(ats, slug) > 0:
                    existing_by_ats.setdefault(ats, set()).add(slug)
                    added[ats].append(slug)
                    break

    updated = {ats: sorted(slugs) for ats, slugs in existing_by_ats.items()}
    total_added = sum(len(v) for v in added.values())

    if not dry_run and total_added > 0:
        with cfg_path.open("w", encoding="utf-8") as fh:
            json.dump(updated, fh, indent=2)
            fh.write("\n")

    return {
        "dry_run": dry_run,
        "probed_count": probed,
        "total_added": total_added,
        "added": added,
        "inactive_existing": inactive_existing if verify_existing else {},
        "totals_by_ats": {ats: len(slugs) for ats, slugs in updated.items()},
    }


def _build_cli() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Expand and verify ATS company slugs.")
    parser.add_argument("--candidates", nargs="*", help="Extra company names to probe across ATS boards")
    parser.add_argument("--max-probes", type=int, default=25, help="Max ATS API probes per run")
    parser.add_argument("--use-gemini", action="store_true", help="Also ask Gemini for candidate companies")
    parser.add_argument("--verify-existing", action="store_true", help="Check existing slugs for 0 jobs/errors")
    parser.add_argument("--skip-remote-feeds", action="store_true", help="Skip scanning Remotive/RemoteOK")
    parser.add_argument("--dry-run", action="store_true", help="Do not modify data/target_companies.json")
    return parser


if __name__ == "__main__":
    args = _build_cli().parse_args()
    result = expand_target_companies(
        candidate_companies=args.candidates,
        scan_remote_feeds=not args.skip_remote_feeds,
        use_gemini=args.use_gemini,
        verify_existing=args.verify_existing,
        max_probes=args.max_probes,
        dry_run=args.dry_run,
    )
    print(json.dumps(result, indent=2))
