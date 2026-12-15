"""Central configuration, rate limits, and Pydantic structured output schemas."""

from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, Optional

from dotenv import load_dotenv
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
TEMPLATES_DIR = BASE_DIR / "templates"

load_dotenv(BASE_DIR / ".env")

WorkModelTag = Literal[
    "INDIA_ONSITE_HYBRID",
    "INDIA_REMOTE",
    "GLOBAL_REMOTE_CONTRACT",
    "VISA_RELOCATION",
    "INELIGIBLE",
]


class Settings(BaseModel):
    """Runtime environment settings and safety invariants."""

    gemini_api_key: str = Field(default_factory=lambda: os.getenv("GEMINI_API_KEY", ""))
    gemini_model: str = Field(
        default_factory=lambda: os.getenv("GEMINI_MODEL") or os.getenv("GEMINI_MODEL_PRIMARY", "gemini-2.5-flash")
    )
    gemini_lite_model: str = Field(
        default_factory=lambda: os.getenv("GEMINI_LITE_MODEL") or os.getenv("GEMINI_MODEL_FAST", "gemini-2.5-flash-lite")
    )

    supabase_url: str = Field(default_factory=lambda: os.getenv("SUPABASE_URL", ""))
    supabase_anon_key: str = Field(default_factory=lambda: os.getenv("SUPABASE_ANON_KEY", ""))
    supabase_service_role_key: str = Field(
        default_factory=lambda: os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
    )

    google_client_id: str = Field(default_factory=lambda: os.getenv("GOOGLE_CLIENT_ID", ""))
    google_client_secret: str = Field(default_factory=lambda: os.getenv("GOOGLE_CLIENT_SECRET", ""))
    token_encryption_key: str = Field(default_factory=lambda: os.getenv("TOKEN_ENCRYPTION_KEY", ""))

    # Strict invariants
    min_match_score: int = Field(default_factory=lambda: int(os.getenv("MIN_MATCH_SCORE", "75")))
    max_job_age_days: int = Field(default_factory=lambda: int(os.getenv("MAX_JOB_AGE_DAYS", "15")))
    max_job_age_hours: int = 360
    gemini_call_delay_seconds: float = 5.0
    playwright_min_delay_seconds: float = 2.0
    playwright_max_delay_seconds: float = 5.0
    daily_application_cap: int = Field(default_factory=lambda: int(os.getenv("DAILY_APPLICATION_CAP", "25")))
    daily_outreach_cap: int = Field(default_factory=lambda: int(os.getenv("DAILY_OUTREACH_CAP", "15")))
    resumes_bucket: str = "resumes"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached runtime Settings loaded from environment variables."""
    return Settings()


# ============================================================================
# Pydantic Structured Output Schemas (Gemini + Storage)
# ============================================================================


class ExperienceItem(BaseModel):
    company: str
    title: str
    location: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    is_current: Optional[bool] = None
    highlights: list[str] = Field(default_factory=list)


class EducationItem(BaseModel):
    institution: str
    degree: Optional[str] = None
    field_of_study: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    gpa: Optional[str] = None


class ProjectItem(BaseModel):
    name: str
    description: Optional[str] = None
    tech_stack: list[str] = Field(default_factory=list)
    url: Optional[str] = None
    highlights: list[str] = Field(default_factory=list)


class CandidateProfile(BaseModel):
    """Structured candidate profile extracted strictly from an uploaded resume."""

    full_name: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None
    location: Optional[str] = None
    headline: Optional[str] = None
    summary: Optional[str] = None
    years_of_experience: Optional[float] = None
    skills: list[str] = Field(default_factory=list)
    target_roles: list[str] = Field(default_factory=list)
    preferred_locations: list[str] = Field(default_factory=list)
    work_authorization: Optional[str] = None
    notice_period: Optional[str] = None
    linkedin_url: Optional[str] = None
    github_url: Optional[str] = None
    portfolio_url: Optional[str] = None
    experience: list[ExperienceItem] = Field(default_factory=list)
    education: list[EducationItem] = Field(default_factory=list)
    projects: list[ProjectItem] = Field(default_factory=list)
    certifications: list[str] = Field(default_factory=list)
    languages: list[str] = Field(default_factory=list)


class JobEvaluation(BaseModel):
    """Structured Gemini fit & India/remote eligibility evaluation for a job."""

    eligible_from_india: bool
    work_model_tag: WorkModelTag
    fit_score: int = Field(ge=0, le=100)
    fit_reasoning: str
    matched_skills: list[str] = Field(default_factory=list)
    missing_skills: list[str] = Field(default_factory=list)
    recommended_for_shortlist: bool


class ParsedJobIngestion(BaseModel):
    """Structured job details extracted during Tier 1/2/3 mobile ingestion."""

    title: Optional[str] = None
    company: Optional[str] = None
    location: Optional[str] = None
    description: Optional[str] = None
    apply_url: Optional[str] = None
    posted_at_text: Optional[str] = None
    eligible_from_india: bool = False
    work_model_tag: WorkModelTag = "INELIGIBLE"


class TailoredExperienceBullets(BaseModel):
    company: str
    title: str
    bullets: list[str] = Field(default_factory=list)


class TailoredProjectBullets(BaseModel):
    name: str
    bullets: list[str] = Field(default_factory=list)


class TailoredResumeContent(BaseModel):
    """Fact-preserving tailored summary, selected skills, and bullet phrasing."""

    tailored_summary: str
    selected_skills: list[str] = Field(default_factory=list)
    tailored_experience: list[TailoredExperienceBullets] = Field(default_factory=list)
    tailored_projects: list[TailoredProjectBullets] = Field(default_factory=list)


class OutreachDraft(BaseModel):
    """Structured 100-word hiring manager / recruiter outreach email draft."""

    subject: str
    body: str


def normalize_external_url(url: Optional[str]) -> Optional[str]:
    """Ensure domain-only links (e.g., linkedin.com/in/..., abhiview.in) have an https:// scheme."""
    if not url:
        return None
    cleaned = url.strip()
    if not cleaned:
        return None
    if cleaned.startswith(("http://", "https://", "mailto:")):
        return cleaned
    if "@" in cleaned and "/" not in cleaned:
        return f"mailto:{cleaned}"
    return f"https://{cleaned.lstrip('/')}"


def create_gemini_client(api_key: Optional[str] = None, *, attempts: int = 1, timeout_ms: int = 20000) -> Any:
    """Create a google-genai Client with bounded HTTP timeout and retry attempts."""
    from google import genai
    from google.genai import types

    key = (api_key or get_settings().gemini_api_key or "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY is not configured.")
    return genai.Client(
        api_key=key,
        http_options=types.HttpOptions(
            timeout=timeout_ms,
            retry_options=types.HttpRetryOptions(attempts=attempts),
        ),
    )


def generate_content_with_retry(
    client: Any,
    *,
    model: Optional[str] = None,
    fallback_model: Optional[str] = None,
    contents: Any,
    config: Any,
    max_retries: int = 0,
    max_total_seconds: float = 45.0,
) -> Any:
    """Call Gemini generate_content with model fallback across healthy free-tier models."""
    import time

    settings = get_settings()
    primary = model or settings.gemini_model
    candidates = [primary]
    for candidate in (
        fallback_model,
        settings.gemini_lite_model,
        settings.gemini_model,
        "gemini-3.5-flash",
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
    ):
        if candidate and candidate not in candidates:
            candidates.append(candidate)

    deadline = time.monotonic() + max_total_seconds
    last_exc: Optional[Exception] = None
    for target_model in candidates:
        for attempt in range(max_retries + 1):
            if time.monotonic() >= deadline and last_exc is not None:
                raise last_exc
            try:
                return client.models.generate_content(
                    model=target_model,
                    contents=contents,
                    config=config,
                )
            except Exception as exc:
                last_exc = exc
                msg = str(exc)
                is_transient = any(
                    code in msg
                    for code in ("503", "504", "429", "404", "UNAVAILABLE", "DEADLINE_EXCEEDED", "RESOURCE_EXHAUSTED", "NOT_FOUND", "timed out")
                )
                if not is_transient:
                    raise
                if attempt < max_retries:
                    time.sleep(2 ** (attempt + 1))
                    continue
                break

    assert last_exc is not None
    raise last_exc

