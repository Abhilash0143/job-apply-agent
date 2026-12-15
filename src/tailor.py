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
    TailoredExperienceBullets,
    TailoredProjectBullets,
    TailoredResumeContent,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
    normalize_external_url,
)
from src.db import (
    get_candidate_profile,
    get_supabase_client,
    log_application_event,
    upload_user_file,
)

_TAILOR_SYSTEM_INSTRUCTION = """You are a strict, zero-fabrication technical resume tailoring assistant.
Given a verified CandidateProfile JSON and a target job posting, tailor ONLY:
1. tailored_summary: A strong, role-aligned 3-4 sentence professional summary highlighting verified years of experience, core tech stack matching the job, and key measurable outcomes from CandidateProfile.
2. selected_skills: Reorder ALL verified skills from CandidateProfile.skills (up to 30), placing the skills most relevant to the target job first. Do not drop valid technical skills that help ATS matching.
3. tailored_experience: Sharpen and reorder bullet points for EVERY (company, title) pair in CandidateProfile.experience using strong action verbs and relevant job-description terminology where truthful, preserving every real metric, scale, and technology.
4. tailored_projects: Sharpen bullet points for EVERY project in CandidateProfile.projects, emphasizing architecture, APIs, databases, and measurable impact aligned to the target role.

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
        model=model or settings.gemini_lite_model,
        fallback_model=settings.gemini_model,
        contents=prompt,
        config=types.GenerateContentConfig(
            system_instruction=_TAILOR_SYSTEM_INSTRUCTION,
            temperature=0.1,
            response_mime_type="application/json",
            response_schema=TailoredResumeContent,
        ),
        max_total_seconds=25.0,
    )
    if getattr(response, "parsed", None) is not None:
        if isinstance(response.parsed, TailoredResumeContent):
            return response.parsed
        return TailoredResumeContent.model_validate(response.parsed)
    if not response.text:
        raise RuntimeError("Gemini returned an empty response while tailoring resume.")
    return TailoredResumeContent.model_validate_json(response.text)


def heuristic_tailor_content(
    profile: CandidateProfile,
    job: dict[str, Any],
) -> TailoredResumeContent:
    """Deterministic fact-preserving tailoring fallback when Gemini hits 503/504."""
    jd_blob = f"{job.get('title', '')} {job.get('description', '')}".lower()
    jd_tokens = {tok for tok in re.findall(r"[a-z0-9.+#]+", jd_blob) if len(tok) >= 3}

    matched_skills: list[str] = []
    other_skills: list[str] = []
    for skill in profile.skills:
        clean = skill.strip()
        if not clean:
            continue
        low = clean.lower()
        core = low.removesuffix(".js")
        if low in jd_blob or (len(core) >= 3 and core in jd_blob):
            matched_skills.append(clean)
        else:
            other_skills.append(clean)

    ordered_skills = matched_skills + other_skills

    def _rank_bullets(bullets: list[str]) -> list[str]:
        def _score(b: str) -> int:
            b_tokens = set(re.findall(r"[a-z0-9.+#]+", b.lower()))
            return len(b_tokens & jd_tokens)

        return sorted(bullets, key=_score, reverse=True)

    tailored_exp = [
        TailoredExperienceBullets(
            company=exp.company,
            title=exp.title,
            bullets=_rank_bullets(list(exp.highlights)),
        )
        for exp in profile.experience
    ]
    tailored_proj = [
        TailoredProjectBullets(
            name=proj.name,
            bullets=_rank_bullets(list(proj.highlights)),
        )
        for proj in profile.projects
    ]

    top_skills_str = ", ".join((matched_skills or ordered_skills)[:6])
    role_title = (job.get("title") or profile.headline or "Software Engineer").strip()
    base_summary = (profile.summary or "").strip()
    if base_summary:
        summary = (
            f"{base_summary} Targeting the {role_title} role with verified hands-on experience in "
            f"{top_skills_str}."
            if top_skills_str
            else base_summary
        )
    else:
        yrs = f"{int(profile.years_of_experience)}+ years" if profile.years_of_experience else "Hands-on"
        summary = (
            f"{yrs} software developer specializing in {top_skills_str}, aligned to {role_title}."
        )

    return TailoredResumeContent(
        tailored_summary=summary,
        selected_skills=ordered_skills,
        tailored_experience=tailored_exp,
        tailored_projects=tailored_proj,
    )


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
    # Prioritize tailored skill ordering first, then preserve remaining verified skills.
    verified_skills_map = {s.strip().lower(): s.strip() for s in profile_obj.skills if s.strip()}
    if tailored_obj and tailored_obj.selected_skills:
        seen_lower: set[str] = set()
        prioritized: list[str] = []
        for s in tailored_obj.selected_skills:
            low = s.strip().lower()
            if low in verified_skills_map and low not in seen_lower:
                prioritized.append(verified_skills_map[low])
                seen_lower.add(low)
        for orig in profile_obj.skills:
            low = orig.strip().lower()
            if low and low not in seen_lower:
                prioritized.append(orig.strip())
                seen_lower.add(low)
        skills = prioritized or list(profile_obj.skills)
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
        proj_dict["url"] = normalize_external_url(proj_dict.get("url"))
        merged_projects.append(proj_dict)

    profile_dict = profile_obj.model_dump(mode="json")
    profile_dict["linkedin_url"] = normalize_external_url(profile_dict.get("linkedin_url"))
    profile_dict["github_url"] = normalize_external_url(profile_dict.get("github_url"))
    profile_dict["portfolio_url"] = normalize_external_url(profile_dict.get("portfolio_url"))

    return {
        "profile": profile_dict,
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
    compact: bool = False,
) -> str:
    """Render the single-column ATS resume template using Jinja2."""
    env = Environment(
        loader=FileSystemLoader(str(template_dir or TEMPLATES_DIR)),
        autoescape=select_autoescape(["html", "xml"]),
    )
    template = env.get_template(template_name)
    return template.render(**merged_context, compact=compact)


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
        browser = pw.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
        )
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


_TECH_KEYWORDS_CANONICAL: list[tuple[str, str]] = [
    ("TypeScript", r"\btypescript\b"),
    ("JavaScript", r"\bjavascript\b"),
    ("Python", r"\bpython\b"),
    ("Java", r"\bjava\b"),
    ("Go", r"\bgolang\b|\bgo\b"),
    ("Rust", r"\brust\b"),
    ("C++", r"\bc\+\+"),
    ("C#", r"\bc#"),
    ("SQL", r"\bsql\b"),
    ("React", r"\breact(?:\.js|js)?\b"),
    ("Next.js", r"\bnext(?:\.js|js)\b"),
    ("Vue.js", r"\bvue(?:\.js|js)?\b"),
    ("Angular", r"\bangular\b"),
    ("Svelte", r"\bsvelte\b"),
    ("HTML5", r"\bhtml5?\b"),
    ("CSS3", r"\bcss3?\b"),
    ("Tailwind CSS", r"\btailwind(?:\s*css)?\b"),
    ("Node.js", r"\bnode(?:\.js|js)\b"),
    ("Express.js", r"\bexpress(?:\.js|js)?\b"),
    ("FastAPI", r"\bfastapi\b"),
    ("Django", r"\bdjango\b"),
    ("Flask", r"\bflask\b"),
    ("Spring Boot", r"\bspring\s*boot\b"),
    ("GraphQL", r"\bgraphql\b"),
    ("REST APIs", r"\brest(?:ful)?\s*apis?\b"),
    ("PostgreSQL", r"\bpostgres(?:ql)?\b"),
    ("MySQL", r"\bmysql\b"),
    ("MongoDB", r"\bmongodb\b"),
    ("Redis", r"\bredis\b"),
    ("Supabase", r"\bsupabase\b"),
    ("Firebase", r"\bfirebase\b"),
    ("Prisma", r"\bprisma\b"),
    ("Docker", r"\bdocker\b"),
    ("Kubernetes", r"\bkubernetes\b|\bk8s\b"),
    ("AWS", r"\baws\b|\bamazon web services\b"),
    ("GCP", r"\bgcp\b|\bgoogle cloud\b"),
    ("Azure", r"\bazure\b"),
    ("Cloudflare", r"\bcloudflare\b"),
    ("CI/CD", r"\bci/cd\b|\bgithub actions\b"),
    ("Git", r"\bgit\b"),
    ("Linux", r"\blinux\b"),
    ("Playwright", r"\bplaywright\b"),
    ("Cypress", r"\bcypress\b"),
    ("Jest", r"\bjest\b"),
    ("Pytest", r"\bpytest\b"),
    ("Microservices", r"\bmicroservices?\b"),
    ("WebSockets", r"\bwebsockets?\b"),
    ("LLM / GenAI", r"\bllms?\b|\bgenerative ai\b|\bgenai\b|\bopenai\b|\bgemini\b"),
    ("RAG", r"\brag\b|\bretrieval[- ]augmented\b"),
]


def _flatten_resume_text(merged: dict[str, Any]) -> str:
    """Flatten merged resume sections into a searchable lowercase string."""
    parts: list[str] = [
        str(merged.get("headline") or ""),
        str(merged.get("summary") or ""),
        " ".join(str(s) for s in (merged.get("prioritized_skills") or [])),
        " ".join(str(s) for s in (merged.get("certifications") or [])),
    ]
    for exp in merged.get("experience") or []:
        if isinstance(exp, dict):
            parts.append(str(exp.get("role") or ""))
            parts.append(str(exp.get("company") or ""))
            parts.extend(str(b) for b in (exp.get("bullets") or []))
    for proj in merged.get("projects") or []:
        if isinstance(proj, dict):
            parts.append(str(proj.get("name") or ""))
            parts.append(str(proj.get("description") or ""))
            parts.extend(str(t) for t in (proj.get("tech_stack") or []))
            parts.extend(str(h) for h in (proj.get("highlights") or []))
    for edu in merged.get("education") or []:
        if isinstance(edu, dict):
            parts.append(str(edu.get("degree") or ""))
            parts.append(str(edu.get("field") or ""))
    return " ".join(parts).lower()


def compute_resume_keyword_coverage(
    profile: CandidateProfile,
    merged: dict[str, Any],
    job: dict[str, Any],
) -> dict[str, Any]:
    """Compute matched/missing JD technical keywords present in the tailored resume."""
    jd_text = f"{job.get('title') or ''} {job.get('description') or ''}".lower()
    resume_text = _flatten_resume_text(merged)

    seen_lower: set[str] = set()
    jd_keywords: list[str] = []

    def _add_kw(label: str) -> None:
        clean = str(label).strip()
        if not clean:
            return
        key = clean.lower()
        if key not in seen_lower:
            seen_lower.add(key)
            jd_keywords.append(clean)

    # 1. Extract canonical technical keywords actually mentioned in the JD
    for label, pattern in _TECH_KEYWORDS_CANONICAL:
        if re.search(pattern, jd_text, flags=re.IGNORECASE):
            _add_kw(label)

    # 2. Include candidate skills explicitly mentioned in the JD (covers niche frameworks/tools)
    for skill in profile.skills:
        s_clean = skill.strip()
        if not s_clean or len(s_clean) < 2:
            continue
        escaped = re.escape(s_clean.lower())
        if re.search(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])", jd_text):
            _add_kw(s_clean)

    # 3. Fold in stored job matched/missing skills if sparse
    for kw_list_name in ("matched_skills", "missing_skills"):
        for kw in job.get(kw_list_name) or []:
            if isinstance(kw, str) and len(kw.strip()) >= 2:
                _add_kw(kw)

    matched_keywords: list[str] = []
    missing_keywords: list[str] = []

    pattern_map = {label.lower(): pat for label, pat in _TECH_KEYWORDS_CANONICAL}
    for kw in jd_keywords:
        pat = pattern_map.get(kw.lower())
        if pat:
            in_resume = bool(re.search(pat, resume_text, flags=re.IGNORECASE))
        else:
            escaped = re.escape(kw.lower())
            in_resume = bool(re.search(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])", resume_text))
        if in_resume:
            matched_keywords.append(kw)
        else:
            missing_keywords.append(kw)

    total = len(jd_keywords)
    pct = round((len(matched_keywords) / total) * 100) if total > 0 else 0
    return {
        "matched_keywords": matched_keywords[:25],
        "missing_keywords": missing_keywords[:15],
        "keyword_match_pct": pct,
    }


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
    tailoring_mode = "gemini"
    try:
        tailored = generate_tailored_content(profile, job, client=gemini_client)
    except Exception as exc:
        msg = str(exc)
        is_transient = any(
            code in msg
            for code in ("503", "504", "429", "UNAVAILABLE", "DEADLINE_EXCEEDED", "RESOURCE_EXHAUSTED", "timed out")
        )
        if not is_transient:
            raise
        tailoring_mode = "heuristic_fallback"
        tailored = heuristic_tailor_content(profile, job)

    merged = merge_profile_and_tailoring(profile, tailored)
    coverage = compute_resume_keyword_coverage(profile, merged, job)
    html_content = render_resume_html(merged, compact=False)
    pdf_bytes, metrics = compile_html_to_pdf(html_content, output_path=output_pdf_path)
    if metrics.get("page_count", 1) > 1:
        html_content = render_resume_html(merged, compact=True)
        pdf_bytes, metrics = compile_html_to_pdf(html_content, output_path=output_pdf_path)

    storage_path: Optional[str] = None
    pdf_url: Optional[str] = None
    db_record: Optional[dict[str, Any]] = None
    tailored_payload_json = {
        **tailored.model_dump(mode="json"),
        **coverage,
    }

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
            "tailored_json": tailored_payload_json,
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
            details={**metrics, **coverage, "tailoring_mode": tailoring_mode},
            client=sb,
        )

    return {
        "dry_run": dry_run,
        "user_id": user_id,
        "job_id": job_id,
        "tailoring_mode": tailoring_mode,
        "storage_path": storage_path,
        "pdf_url": pdf_url,
        "metrics": metrics,
        **coverage,
        "tailored": tailored_payload_json,
        "db_record": db_record,
    }
