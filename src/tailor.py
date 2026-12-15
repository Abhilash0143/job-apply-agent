"""Gemini resume tailoring, Jinja2 HTML rendering, Playwright PDF compilation, and Storage upload."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Optional

from google import genai
from google.genai import types
from jinja2 import Environment, FileSystemLoader, select_autoescape
from playwright.sync_api import sync_playwright

from src.config import (
    TEMPLATES_DIR,
    CandidateProfile,
    TailoredResumeContent,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
)
from src.db import (
    get_candidate_profile,
    get_supabase_client,
    log_application_event,
    upload_user_file,
)

_TAILOR_SYSTEM_INSTRUCTION = """You are a strict, zero-fabrication technical resume tailoring assistant.
Given a verified CandidateProfile JSON and a target job posting, tailor ONLY:
1. tailored_summary: A concise 2-3 sentence summary aligned to the target role using only verified experience and skills.
2. selected_skills: A prioritized subset (max 16) of skills that already exist in CandidateProfile.skills.
3. tailored_experience: Reordered/tightened bullet points for each (company, title) pair from CandidateProfile.experience, keeping every metric, technology, and claim 100% faithful to the original facts. Keep total bullets concise so the resume fits on 1 page.
4. tailored_projects: Tightened bullet points for relevant projects from CandidateProfile.projects.

Strict prohibitions:
- NEVER invent new employers, titles, dates, degrees, certifications, projects, skills, or unverified numeric metrics.
- NEVER modify company names, job titles, or project names.
"""


def _get_gemini_client(api_key: Optional[str] = None) -> genai.Client:
    return create_gemini_client(api_key=api_key)


def generate_tailored_content(
    profile: CandidateProfile | dict[str, Any],
    job: dict[str, Any],
    *,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> TailoredResumeContent:
    """Use Gemini structured output to tailor summary, skills, and existing bullets."""
    settings = get_settings()
    gemini_client = client or _get_gemini_client()
    profile_obj = (
        profile
        if isinstance(profile, CandidateProfile)
        else CandidateProfile.model_validate(profile)
    )

    prompt = (
        f"Verified CandidateProfile JSON:\n{profile_obj.model_dump_json()}\n\n"
        f"Target Job Posting:\n"
        f"- Title: {job.get('title', '')}\n"
        f"- Company: {job.get('company', '')}\n"
        f"- Location: {job.get('location') or ''}\n"
        f"- Description:\n{(job.get('description') or '')[:6000]}"
    )

    response = generate_content_with_retry(
        gemini_client,
        model=model or settings.gemini_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            system_instruction=_TAILOR_SYSTEM_INSTRUCTION,
            temperature=0.1,
            response_mime_type="application/json",
            response_schema=TailoredResumeContent,
        ),
    )
    if getattr(response, "parsed", None) is not None:
        if isinstance(response.parsed, TailoredResumeContent):
            return response.parsed
        return TailoredResumeContent.model_validate(response.parsed)
    if not response.text:
        raise RuntimeError("Gemini returned an empty response while tailoring resume.")
    return TailoredResumeContent.model_validate_json(response.text)


def merge_profile_and_tailoring(
    profile: CandidateProfile | dict[str, Any],
    tailored: Optional[TailoredResumeContent | dict[str, Any]] = None,
) -> dict[str, Any]:
    """Merge verified structural fields from profile_json with tailored text safely."""
    profile_obj = (
        profile
        if isinstance(profile, CandidateProfile)
        else CandidateProfile.model_validate(profile)
    )
    tailored_obj = (
        tailored
        if isinstance(tailored, TailoredResumeContent)
        else (TailoredResumeContent.model_validate(tailored) if tailored else None)
    )

    # Structural fields always come strictly from profile_obj (never LLM-generated).
    verified_skills_map = {s.strip().lower(): s.strip() for s in profile_obj.skills if s.strip()}
    if tailored_obj and tailored_obj.selected_skills:
        filtered_skills = [
            verified_skills_map[s.strip().lower()]
            for s in tailored_obj.selected_skills
            if s.strip().lower() in verified_skills_map
        ]
        skills = filtered_skills or list(profile_obj.skills)
    else:
        skills = list(profile_obj.skills)

    exp_bullet_map: dict[tuple[str, str], list[str]] = {}
    if tailored_obj:
        for item in tailored_obj.tailored_experience:
            key = (item.company.strip().lower(), item.title.strip().lower())
            if item.bullets:
                exp_bullet_map[key] = item.bullets

    merged_experience: list[dict[str, Any]] = []
    for exp in profile_obj.experience:
        exp_dict = exp.model_dump(mode="json")
        key = (exp.company.strip().lower(), exp.title.strip().lower())
        if key in exp_bullet_map:
            exp_dict["highlights"] = exp_bullet_map[key]
        merged_experience.append(exp_dict)

    proj_bullet_map: dict[str, list[str]] = {}
    if tailored_obj:
        for proj in tailored_obj.tailored_projects:
            if proj.bullets:
                proj_bullet_map[proj.name.strip().lower()] = proj.bullets

    merged_projects: list[dict[str, Any]] = []
    for proj in profile_obj.projects:
        proj_dict = proj.model_dump(mode="json")
        key = proj.name.strip().lower()
        if key in proj_bullet_map:
            proj_dict["highlights"] = proj_bullet_map[key]
        merged_projects.append(proj_dict)

    return {
        "profile": profile_obj.model_dump(mode="json"),
        "summary": (tailored_obj.tailored_summary if tailored_obj else None) or profile_obj.summary,
        "skills": skills,
        "experience": merged_experience,
        "projects": merged_projects,
        "education": [edu.model_dump(mode="json") for edu in profile_obj.education],
    }


def render_resume_html(
    merged_context: dict[str, Any],
    *,
    template_dir: Optional[Path] = None,
    template_name: str = "resume_template.html",
) -> str:
    """Render the single-column ATS resume template using Jinja2."""
    env = Environment(
        loader=FileSystemLoader(str(template_dir or TEMPLATES_DIR)),
        autoescape=select_autoescape(["html", "xml"]),
    )
    template = env.get_template(template_name)
    return template.render(**merged_context)


def count_pdf_pages(pdf_bytes: bytes) -> int:
    """Count page objects inside generated PDF bytes."""
    matches = re.findall(rb"/Type\s*/Page\b(?!s)", pdf_bytes)
    return len(matches)


def compile_html_to_pdf(
    html_content: str,
    *,
    output_path: Optional[str | Path] = None,
    screenshot_path: Optional[str | Path] = None,
) -> tuple[bytes, dict[str, Any]]:
    """Compile HTML into an A4 PDF using Playwright Chromium and inspect single-page fit."""
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            # A4 width at 96 DPI (~794px), height ~1123px
            page = browser.new_page(viewport={"width": 794, "height": 1123})
            page.set_content(html_content, wait_until="load")
            page.emulate_media(media="print")

            layout_metrics = page.evaluate(
                """() => {
                    const el = document.querySelector('.resume-page') || document.body;
                    const rect = el.getBoundingClientRect();
                    return {
                        scrollHeight: document.documentElement.scrollHeight,
                        contentHeightPx: Math.round(rect.height),
                        contentWidthPx: Math.round(rect.width),
                    };
                }"""
            )

            if screenshot_path:
                shot_file = Path(screenshot_path)
                shot_file.parent.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(shot_file), full_page=True)

            pdf_bytes = page.pdf(
                format="A4",
                print_background=True,
                prefer_css_page_size=True,
            )
        finally:
            browser.close()

    page_count = count_pdf_pages(pdf_bytes)
    metrics = {
        **layout_metrics,
        "page_count": page_count,
        "fits_single_page": page_count == 1,
        "pdf_size_bytes": len(pdf_bytes),
    }

    if output_path:
        out_file = Path(output_path)
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_bytes(pdf_bytes)

    return pdf_bytes, metrics


def tailor_resume_for_job(
    user_id: str,
    job_id: str,
    *,
    dry_run: bool = False,
    output_pdf_path: Optional[str | Path] = None,
    gemini_client: Optional[genai.Client] = None,
) -> dict[str, Any]:
    """Tailor a user's resume for a job, compile PDF, upload to Storage, and save DB row."""
    sb = get_supabase_client(use_service_role=True)
    profile_row = get_candidate_profile(user_id, client=sb)
    if not profile_row or not profile_row.get("profile_json"):
        raise ValueError(f"No parsed candidate_profiles.profile_json found for user {user_id}.")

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

    profile = CandidateProfile.model_validate(profile_row["profile_json"])
    tailored = generate_tailored_content(profile, job, client=gemini_client)
    merged = merge_profile_and_tailoring(profile, tailored)
    html_content = render_resume_html(merged)
    pdf_bytes, metrics = compile_html_to_pdf(html_content, output_path=output_pdf_path)

    storage_path: Optional[str] = None
    pdf_url: Optional[str] = None
    db_record: Optional[dict[str, Any]] = None

    if not dry_run:
        storage_path = upload_user_file(
            user_id=user_id,
            relative_path=f"tailored/{job_id}.pdf",
            data=pdf_bytes,
            content_type="application/pdf",
            client=sb,
        )
        try:
            signed = sb.storage.from_(get_settings().resumes_bucket).create_signed_url(
                storage_path, 60 * 60 * 24 * 7
            )
            pdf_url = signed.get("signedURL") or signed.get("signedUrl")
        except Exception:
            pdf_url = None

        existing_res = (
            sb.table("tailored_resumes")
            .select("version")
            .eq("user_id", user_id)
            .eq("job_id", job_id)
            .limit(1)
            .execute()
        )
        next_version = (existing_res.data[0]["version"] + 1) if existing_res.data else 1
        payload = {
            "user_id": user_id,
            "job_id": job_id,
            "tailored_json": tailored.model_dump(mode="json"),
            "html_content": html_content,
            "storage_path": storage_path,
            "pdf_url": pdf_url,
            "version": next_version,
        }
        up_res = (
            sb.table("tailored_resumes")
            .upsert(payload, on_conflict="user_id,job_id")
            .execute()
        )
        db_record = up_res.data[0] if up_res.data else payload
        log_application_event(
            user_id=user_id,
            job_id=job_id,
            action="TAILORED",
            status="SUCCESS",
            details=metrics,
            client=sb,
        )

    return {
        "dry_run": dry_run,
        "user_id": user_id,
        "job_id": job_id,
        "storage_path": storage_path,
        "pdf_url": pdf_url,
        "metrics": metrics,
        "tailored": tailored.model_dump(mode="json"),
        "db_record": db_record,
    }
