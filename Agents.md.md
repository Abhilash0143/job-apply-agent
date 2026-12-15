---
description: Master multi-user architecture, Google OAuth + Gmail linking, PDF/DOCX resume auto-parser, 15-day freshness rules, India/global remote filtering, 3-tier mobile PWA ingestion, and human-in-the-loop safety guardrails.
---

# Project Overview
This workspace implements a multi-user, human-in-the-loop, mobile-accessible job discovery, resume tailoring, pre-submit form filling, and hiring manager outreach platform:
- **Backend & Automation:** Python 3.11+, official `google-genai` SDK, Playwright, `python-jobspy`, `python-docx`, Jinja2, Pydantic, Supabase (`supabase-py`), Gmail API (`google-api-python-client`), `cryptography` (Fernet).
- **Frontend PWA (`web/`):** Vite + React + TypeScript + Tailwind CSS installable Progressive Web App hosted on Cloudflare Pages or Vercel.
- **Cloud Scheduler:** GitHub Actions cron workflows for 6-hour multi-user discovery/tailoring/drafting and weekly ATS company expansion.

# Directory Layout
- `AGENTS.md` — Project instructions and invariants (this file)
- `.env` — Local secrets (`GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`; never commit)
- `supabase/schema.sql` — Multi-tenant PostgreSQL schema (`candidate_profiles`, `user_integrations`, `jobs`, `tailored_resumes`, `outreach_emails`, `portal_sessions`, `application_logs`), RLS policies, and `on_auth_user_created` trigger
- `data/target_companies.json` — Curated ATS company slugs (`greenhouse`, `lever`, `ashby`, `workable`, `smartrecruiters`)
- `data/search_queries.json` — Base role and location templates for India local and international remote searches
- `templates/resume_template.html` — Single-column ATS-compatible HTML/CSS resume template
- `src/config.py` — Environment configuration, rate limits, and Pydantic structured output schemas
- `src/db.py` — Supabase PostgreSQL & Storage operations, Fernet encryption helpers, cross-board fingerprint deduplication, and 15-day freshness cleanup
- `src/profile_parser.py` — Multimodal Gemini parser extracting structured `CandidateProfile` JSON from uploaded `.pdf` or `.docx` resumes
- `src/discovery.py` — Multi-source job fetcher (ATS feeds + `python-jobspy` + remote feeds), 15-day filter, and Gemini eligibility/fit scorer per user
- `src/expand_companies.py` — Weekly ATS company slug auto-discovery script
- `src/ingest.py` — 3-tier cascading mobile job ingestion (URL -> Pasted Text -> Multimodal Screenshots)
- `src/tailor.py` — Gemini resume tailoring + Jinja2/Playwright PDF compiler + Supabase Storage upload (`resumes/{user_id}/`)
- `src/outreach.py` — Hiring manager/recruiter contact discovery, Gemini 100-word email drafter, and per-user Gmail API Draft/Send handler
- `src/session_manager.py` — Encrypted per-user, per-portal Playwright `storage_state` persistence (`linkedin`, `naukri`, `apna`, `workday`)
- `worker.py` — Polls `QUEUED` jobs and `APPROVED_TO_SEND` outreach emails across users, runs headed Playwright with login/CAPTCHA pauses, and stops before final Submit
- `main.py` — CLI entrypoint supporting `--stage` (`discover`, `tailor`, `draft-outreach`, `discover-tailor-draft`, `ingest`, `expand`), `--user-id`, and `--dry-run`
- `.github/workflows/discover.yml` — Scheduled 6-hour cloud discovery, tailoring & outreach drafting workflow
- `web/` — Mobile-first Vite + React + TypeScript PWA dashboard

# Strict Engineering & Safety Invariants
1. **Official Gemini SDK Only:** Always use `from google import genai` and `from google.genai import types` (`google-genai` package). Never use deprecated `google-generativeai`. Default to `gemini-2.5-flash` or `gemini-2.5-flash-lite` via `src/config.py`, and enforce Pydantic structured outputs (`response_mime_type="application/json"`, `response_schema=...`).
2. **Multi-User Isolation & Google OAuth Gmail Linking:**
   - Every user-owned table (`candidate_profiles`, `user_integrations`, `jobs`, `tailored_resumes`, `outreach_emails`, `portal_sessions`, `application_logs`) MUST enforce `user_id UUID REFERENCES auth.users(id)` with strict Row-Level Security (`auth.uid() = user_id`), and Storage objects MUST be namespaced under `{user_id}/`.
   - `web/src/pages/LoginPage.tsx` MUST provide single-click **"Continue with Google"** (`supabase.auth.signInWithOAuth`) requesting `scopes: 'https://www.googleapis.com/auth/gmail.compose'` with `access_type: 'offline'` and `prompt: 'consent'`, capturing `provider_refresh_token` upon login and encrypting it via Fernet (`TOKEN_ENCRYPTION_KEY`) in `user_integrations`.
   - Never rely on local single-user `credentials.json` or `token.json` files; `src/outreach.py` MUST authenticate per `user_id` using their decrypted refresh token.
3. **Resume-to-Profile Auto-Extraction (`src/profile_parser.py`):**
   - Accept `.pdf` (passed via `types.Part.from_bytes`) and `.docx` (extracted via `python-docx`), returning structured JSON matching `CandidateProfile`.
   - Strictly instruct Gemini to extract ONLY facts present in the uploaded document, leaving missing fields `null` or empty rather than inventing details.
4. **Strict 15-Day Freshness Cutoff (`MAX_JOB_AGE_DAYS=15`):**
   - Discard any job posted more than 15 days (`360 hours`) prior to current UTC time before calling Gemini.
   - Pass `hours_old=360` to `python-jobspy` and filter ATS/RSS posting timestamps in Python.
   - Sort jobs newest-first (`posted_at DESC`) and hide unapplied `SHORTLISTED` jobs older than 15 days.
5. **India & International Remote Eligibility Filter:**
   - Query both Indian locations (`Bengaluru`, `India`) and international remote sources (`is_remote=True` + remote boards).
   - Pre-filter country-locked strings in Python (`"US only"`, `"UK only"`, `"EU residents only"`, `"US Citizen or Green Card"`).
   - Include `eligible_from_india: bool` and `work_model_tag: Literal["INDIA_ONSITE_HYBRID", "INDIA_REMOTE", "GLOBAL_REMOTE_CONTRACT", "VISA_RELOCATION", "INELIGIBLE"]` in Gemini's structured evaluation schema; reject `INELIGIBLE` roles automatically.
6. **Cross-Board Deduplication (`src/db.py`):** Deduplicate per `user_id` by both `canonical_url` and normalized `job_fingerprint` (`normalized_company::normalized_title::normalized_location`), always prioritizing direct ATS URLs over aggregator URLs.
7. **Zero Resume & Email Fabrication:** Prompts MUST instruct Gemini to use ONLY verified facts, roles, dates, and projects from the user's `candidate_profiles.profile_json`. Structural fields (company names, titles, dates, degrees, contact links) must be injected directly from `profile_json` into `templates/resume_template.html`—never generated by the LLM.
8. **Human-in-the-Loop Submit & Send Gates (Mandatory):**
   - `worker.py` MUST run Playwright in headed mode (`headless=False`) and pause BEFORE clicking the final Submit button, setting status to `READY_TO_SUBMIT` and awaiting explicit user confirmation. Never bypass CAPTCHAs, OTPs, or login walls automatically; set status to `AUTH_REQUIRED`, wait for manual login, and save updated encrypted `storage_state`.
   - `src/outreach.py` MUST save generated outreach emails as drafts (`DRAFTED`) and create a Gmail Draft with the tailored PDF attached, sending an email ONLY when the user explicitly sets `status == 'APPROVED_TO_SEND'` in the React PWA (enforcing `DAILY_OUTREACH_CAP=15`).
9. **3-Tier Cascading Mobile Ingestion (`src/ingest.py` & `web/`):**
   - **Tier 1 (URL):** Attempt fetch/scrape; if blocked (`401/403/429`), redirected to login, or extracted text < 250 chars, return `FALLBACK_REQUIRED` while preserving `saved_url`.
   - **Tier 2 (Text):** Parse raw pasted JD text (>= 100 chars) via Gemini structured output.
   - **Tier 3 (Vision):** Parse 1–3 uploaded screenshots (`image/png`, `image/jpeg`, `image/webp`) via `types.Part.from_bytes`.
   - Configure `web/public/manifest.json` with `POST` `multipart/form-data` `share_target` (`/share-target`) accepting `title`, `text`, `url`, and `screenshots` (`image/*`), intercepted by a Service Worker storing payloads in IndexedDB.
10. **Rate Limiting & Secret Hygiene:** Enforce >= 5s delay between Gemini API calls, randomized 2–5s delays between Playwright actions, `DAILY_APPLICATION_CAP=25`, and `DAILY_OUTREACH_CAP=15`. Never expose `SUPABASE_SERVICE_ROLE_KEY`, `GOOGLE_CLIENT_SECRET`, or `TOKEN_ENCRYPTION_KEY` in `web/`.

# Antigravity Workflow & Verification Rules
1. **Plan First:** Output a concise file-by-file plan and await user approval before creating or modifying multi-file modules.
2. **Incremental Verification:** Build and verify one module at a time. Generate a sample PDF and verify single-page layout in the browser when building `src/tailor.py`. Never submit live job applications or send live outreach emails during automated tests.