"""Multimodal Gemini resume parser extracting structured CandidateProfile JSON."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Optional

from docx import Document
from google import genai
from google.genai import types

from src.config import (
    CandidateProfile,
    create_gemini_client,
    generate_content_with_retry,
    get_settings,
    normalize_external_url,
)
from src.db import upload_user_file, upsert_candidate_profile

_EXTRACTION_SYSTEM_INSTRUCTION = """You are a strict, zero-fabrication resume extraction engine.
Your job is to extract candidate information into the requested JSON schema using ONLY facts explicitly written in the provided resume.

Strict rules:
1. NEVER invent, guess, infer, or extrapolate missing details.
2. If a scalar field (such as phone, location, summary, headline, work_authorization, notice_period, linkedin_url, github_url, portfolio_url, start_date, end_date, gpa, years_of_experience) is not explicitly stated in the resume, set it to null.
3. If a list field (such as certifications, languages, target_roles, preferred_locations, projects, highlights) has no explicit entries in the resume, return an empty list [].
4. Preserve exact company names, job titles, institution names, degrees, dates, and URLs as written in the resume.
5. For years_of_experience, only set a number if it is explicitly stated or directly unambiguous from stated employment dates; otherwise set it to null.
"""


def get_gemini_client(api_key: Optional[str] = None) -> genai.Client:
    """Create an official google-genai Client configured with GEMINI_API_KEY."""
    return create_gemini_client(api_key=api_key)


def extract_text_from_docx(file_bytes: bytes) -> str:
    """Extract text from paragraphs, tables, and headers/footers of a .docx resume."""
    doc = Document(io.BytesIO(file_bytes))
    lines: list[str] = []

    for section in doc.sections:
        for header_para in section.header.paragraphs:
            text = header_para.text.strip()
            if text:
                lines.append(text)

    for para in doc.paragraphs:
        text = para.text.strip()
        if text:
            lines.append(text)

    for table in doc.tables:
        for row in table.rows:
            row_cells = [cell.text.strip().replace("\n", " | ") for cell in row.cells]
            non_empty = [cell for cell in row_cells if cell]
            if non_empty:
                lines.append(" | ".join(dict.fromkeys(non_empty)))

    return "\n".join(lines).strip()


def _detect_extension(filename: str) -> str:
    suffix = Path(filename).suffix.lower()
    if suffix not in {".pdf", ".docx"}:
        raise ValueError(f"Unsupported resume format '{suffix or 'unknown'}'. Expected .pdf or .docx.")
    return suffix


def parse_resume_bytes(
    file_bytes: bytes,
    filename: str,
    *,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> CandidateProfile:
    """Extract a structured CandidateProfile from .pdf or .docx bytes using Gemini."""
    if not file_bytes:
        raise ValueError("Resume file is empty.")

    ext = _detect_extension(filename)
    settings = get_settings()
    gemini_client = client or get_gemini_client()
    model_name = model or settings.gemini_model

    if ext == ".pdf":
        contents: list[types.Part | str] = [
            types.Part.from_bytes(data=file_bytes, mime_type="application/pdf"),
            "Extract the candidate's structured profile from this PDF resume. "
            "Include only explicitly stated facts; leave missing fields null or empty.",
        ]
    else:
        docx_text = extract_text_from_docx(file_bytes)
        if not docx_text:
            raise ValueError("No readable text found inside the uploaded .docx resume.")
        contents = [
            f"Resume text extracted from {Path(filename).name}:\n\n{docx_text}\n\n"
            "Extract the candidate's structured profile from this resume text. "
            "Include only explicitly stated facts; leave missing fields null or empty.",
        ]

    response = generate_content_with_retry(
        gemini_client,
        model=model_name,
        contents=contents,
        config=types.GenerateContentConfig(
            system_instruction=_EXTRACTION_SYSTEM_INSTRUCTION,
            temperature=0.0,
            response_mime_type="application/json",
            response_schema=CandidateProfile,
        ),
    )

    if getattr(response, "parsed", None) is not None:
        profile = (
            response.parsed
            if isinstance(response.parsed, CandidateProfile)
            else CandidateProfile.model_validate(response.parsed)
        )
    elif response.text:
        profile = CandidateProfile.model_validate_json(response.text)
    else:
        raise RuntimeError("Gemini returned an empty response while parsing the resume.")

    profile.linkedin_url = normalize_external_url(profile.linkedin_url)
    profile.github_url = normalize_external_url(profile.github_url)
    profile.portfolio_url = normalize_external_url(profile.portfolio_url)
    for proj in profile.projects:
        proj.url = normalize_external_url(proj.url)
    return profile


def parse_resume_file(
    file_path: str | Path,
    *,
    client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> CandidateProfile:
    """Read a local .pdf or .docx file and extract a structured CandidateProfile."""
    path = Path(file_path)
    if not path.is_file():
        raise FileNotFoundError(f"Resume file not found: {path}")
    return parse_resume_bytes(
        path.read_bytes(),
        path.name,
        client=client,
        model=model,
    )


def parse_and_save_profile(
    user_id: str,
    file_bytes: bytes,
    filename: str,
    *,
    upload_to_storage: bool = True,
    gemini_client: Optional[genai.Client] = None,
    model: Optional[str] = None,
) -> CandidateProfile:
    """Parse an uploaded resume and persist the profile (and optionally raw file) for a user."""
    ext = _detect_extension(filename)
    profile = parse_resume_bytes(
        file_bytes,
        filename,
        client=gemini_client,
        model=model,
    )

    storage_path: Optional[str] = None
    if upload_to_storage:
        content_type = (
            "application/pdf"
            if ext == ".pdf"
            else "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        )
        safe_name = Path(filename).name
        storage_path = upload_user_file(
            user_id=user_id,
            relative_path=f"source/{safe_name}",
            data=file_bytes,
            content_type=content_type,
        )

    upsert_candidate_profile(
        user_id=user_id,
        profile=profile,
        resume_filename=Path(filename).name,
        resume_storage_path=storage_path,
    )
    return profile
