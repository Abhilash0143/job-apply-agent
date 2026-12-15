-- Multi-tenant Supabase PostgreSQL schema for Job Apply Agent
-- Enforces strict per-user isolation via Row-Level Security (auth.uid() = user_id),
-- storage path namespacing (resumes/{user_id}/...), and automatic profile provisioning.

-- ============================================================================
-- 1. Extensions
-- ============================================================================
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 2. Helper Trigger Function: updated_at
-- ============================================================================
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

-- ============================================================================
-- 3. Tables
-- ============================================================================

-- 3.1 Candidate Profiles (1:1 with auth.users)
CREATE TABLE IF NOT EXISTS public.candidate_profiles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT,
    full_name TEXT,
    profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    resume_filename TEXT,
    resume_storage_path TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    parsed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3.2 User Integrations (Encrypted per-user OAuth refresh tokens, e.g., Google Gmail)
CREATE TABLE IF NOT EXISTS public.user_integrations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'google',
    provider_email TEXT,
    encrypted_refresh_token TEXT,
    scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    gmail_connected BOOLEAN NOT NULL DEFAULT FALSE,
    token_updated_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, provider)
);

-- 3.3 Jobs (Discovered, evaluated, ingested, and queued per user)
CREATE TABLE IF NOT EXISTS public.jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    company TEXT NOT NULL,
    location TEXT,
    description TEXT,
    canonical_url TEXT,
    apply_url TEXT,
    saved_url TEXT,
    source TEXT NOT NULL,
    source_tier TEXT NOT NULL DEFAULT 'ats',
    is_direct_ats BOOLEAN NOT NULL DEFAULT FALSE,
    job_fingerprint TEXT NOT NULL,
    posted_at TIMESTAMPTZ,
    discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    eligible_from_india BOOLEAN NOT NULL DEFAULT FALSE,
    work_model_tag TEXT NOT NULL DEFAULT 'INELIGIBLE'
        CHECK (work_model_tag IN (
            'INDIA_ONSITE_HYBRID',
            'INDIA_REMOTE',
            'GLOBAL_REMOTE_CONTRACT',
            'VISA_RELOCATION',
            'INELIGIBLE'
        )),
    fit_score INTEGER CHECK (fit_score IS NULL OR (fit_score >= 0 AND fit_score <= 100)),
    fit_reasoning TEXT,
    matched_skills TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    missing_skills TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    evaluation_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'DISCOVERED'
        CHECK (status IN (
            'DISCOVERED',
            'SHORTLISTED',
            'QUEUED',
            'IN_PROGRESS',
            'AUTH_REQUIRED',
            'READY_TO_SUBMIT',
            'SUBMITTED',
            'FAILED',
            'SKIPPED',
            'INELIGIBLE',
            'EXPIRED',
            'FALLBACK_REQUIRED',
            'ARCHIVED'
        )),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, job_fingerprint)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_user_canonical_url
    ON public.jobs (user_id, canonical_url)
    WHERE canonical_url IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_jobs_user_status_posted_at
    ON public.jobs (user_id, status, posted_at DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_posted_at
    ON public.jobs (posted_at);

-- 3.4 Tailored Resumes (Per-user, per-job tailored resume content & PDF path)
CREATE TABLE IF NOT EXISTS public.tailored_resumes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    job_id UUID NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
    tailored_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    html_content TEXT,
    storage_path TEXT,
    pdf_url TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, job_id)
);

-- 3.5 Outreach Emails (Drafted & human-approved Gmail outreach)
CREATE TABLE IF NOT EXISTS public.outreach_emails (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    job_id UUID NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
    tailored_resume_id UUID REFERENCES public.tailored_resumes(id) ON DELETE SET NULL,
    recipient_name TEXT,
    recipient_title TEXT,
    recipient_email TEXT,
    contact_source TEXT,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    gmail_draft_id TEXT,
    gmail_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'DRAFTED'
        CHECK (status IN (
            'DRAFTED',
            'APPROVED_TO_SEND',
            'SENT',
            'FAILED',
            'SKIPPED'
        )),
    sent_at TIMESTAMPTZ,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outreach_emails_user_status
    ON public.outreach_emails (user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_outreach_emails_user_sent_at
    ON public.outreach_emails (user_id, sent_at DESC)
    WHERE status = 'SENT';

-- 3.6 Portal Sessions (Fernet-encrypted Playwright storage_state per user & portal)
CREATE TABLE IF NOT EXISTS public.portal_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    portal TEXT NOT NULL, -- e.g., 'linkedin', 'naukri', 'apna', 'workday'
    encrypted_storage_state TEXT NOT NULL,
    is_valid BOOLEAN NOT NULL DEFAULT TRUE,
    last_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, portal)
);

-- 3.7 Application Logs (Audit trail for discovery, pre-submit pauses, and actions)
CREATE TABLE IF NOT EXISTS public.application_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    job_id UUID REFERENCES public.jobs(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    screenshot_path TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_application_logs_user_created_at
    ON public.application_logs (user_id, created_at DESC);

-- ============================================================================
-- 4. Updated-At Triggers
-- ============================================================================
DROP TRIGGER IF EXISTS trg_candidate_profiles_updated_at ON public.candidate_profiles;
CREATE TRIGGER trg_candidate_profiles_updated_at
    BEFORE UPDATE ON public.candidate_profiles
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_user_integrations_updated_at ON public.user_integrations;
CREATE TRIGGER trg_user_integrations_updated_at
    BEFORE UPDATE ON public.user_integrations
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_jobs_updated_at ON public.jobs;
CREATE TRIGGER trg_jobs_updated_at
    BEFORE UPDATE ON public.jobs
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_tailored_resumes_updated_at ON public.tailored_resumes;
CREATE TRIGGER trg_tailored_resumes_updated_at
    BEFORE UPDATE ON public.tailored_resumes
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_outreach_emails_updated_at ON public.outreach_emails;
CREATE TRIGGER trg_outreach_emails_updated_at
    BEFORE UPDATE ON public.outreach_emails
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_portal_sessions_updated_at ON public.portal_sessions;
CREATE TRIGGER trg_portal_sessions_updated_at
    BEFORE UPDATE ON public.portal_sessions
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 5. Auth User Created Trigger (Auto-provision candidate_profiles)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.candidate_profiles (
        user_id,
        email,
        full_name,
        profile_json
    )
    VALUES (
        NEW.id,
        NEW.email,
        NULLIF(
            COALESCE(
                NEW.raw_user_meta_data ->> 'full_name',
                NEW.raw_user_meta_data ->> 'name',
                ''
            ),
            ''
        ),
        '{}'::jsonb
    )
    ON CONFLICT (user_id) DO NOTHING;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ============================================================================
-- 6. Row-Level Security (RLS) Policies
-- ============================================================================

-- Enable RLS on all user-owned tables
ALTER TABLE public.candidate_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tailored_resumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.application_logs ENABLE ROW LEVEL SECURITY;

-- 6.1 candidate_profiles
DROP POLICY IF EXISTS "candidate_profiles_select_own" ON public.candidate_profiles;
CREATE POLICY "candidate_profiles_select_own"
    ON public.candidate_profiles FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "candidate_profiles_insert_own" ON public.candidate_profiles;
CREATE POLICY "candidate_profiles_insert_own"
    ON public.candidate_profiles FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "candidate_profiles_update_own" ON public.candidate_profiles;
CREATE POLICY "candidate_profiles_update_own"
    ON public.candidate_profiles FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "candidate_profiles_delete_own" ON public.candidate_profiles;
CREATE POLICY "candidate_profiles_delete_own"
    ON public.candidate_profiles FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.2 user_integrations
DROP POLICY IF EXISTS "user_integrations_select_own" ON public.user_integrations;
CREATE POLICY "user_integrations_select_own"
    ON public.user_integrations FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "user_integrations_insert_own" ON public.user_integrations;
CREATE POLICY "user_integrations_insert_own"
    ON public.user_integrations FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "user_integrations_update_own" ON public.user_integrations;
CREATE POLICY "user_integrations_update_own"
    ON public.user_integrations FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "user_integrations_delete_own" ON public.user_integrations;
CREATE POLICY "user_integrations_delete_own"
    ON public.user_integrations FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.3 jobs
DROP POLICY IF EXISTS "jobs_select_own" ON public.jobs;
CREATE POLICY "jobs_select_own"
    ON public.jobs FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "jobs_insert_own" ON public.jobs;
CREATE POLICY "jobs_insert_own"
    ON public.jobs FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "jobs_update_own" ON public.jobs;
CREATE POLICY "jobs_update_own"
    ON public.jobs FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "jobs_delete_own" ON public.jobs;
CREATE POLICY "jobs_delete_own"
    ON public.jobs FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.4 tailored_resumes
DROP POLICY IF EXISTS "tailored_resumes_select_own" ON public.tailored_resumes;
CREATE POLICY "tailored_resumes_select_own"
    ON public.tailored_resumes FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "tailored_resumes_insert_own" ON public.tailored_resumes;
CREATE POLICY "tailored_resumes_insert_own"
    ON public.tailored_resumes FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "tailored_resumes_update_own" ON public.tailored_resumes;
CREATE POLICY "tailored_resumes_update_own"
    ON public.tailored_resumes FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "tailored_resumes_delete_own" ON public.tailored_resumes;
CREATE POLICY "tailored_resumes_delete_own"
    ON public.tailored_resumes FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.5 outreach_emails
DROP POLICY IF EXISTS "outreach_emails_select_own" ON public.outreach_emails;
CREATE POLICY "outreach_emails_select_own"
    ON public.outreach_emails FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "outreach_emails_insert_own" ON public.outreach_emails;
CREATE POLICY "outreach_emails_insert_own"
    ON public.outreach_emails FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "outreach_emails_update_own" ON public.outreach_emails;
CREATE POLICY "outreach_emails_update_own"
    ON public.outreach_emails FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "outreach_emails_delete_own" ON public.outreach_emails;
CREATE POLICY "outreach_emails_delete_own"
    ON public.outreach_emails FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.6 portal_sessions
DROP POLICY IF EXISTS "portal_sessions_select_own" ON public.portal_sessions;
CREATE POLICY "portal_sessions_select_own"
    ON public.portal_sessions FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "portal_sessions_insert_own" ON public.portal_sessions;
CREATE POLICY "portal_sessions_insert_own"
    ON public.portal_sessions FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "portal_sessions_update_own" ON public.portal_sessions;
CREATE POLICY "portal_sessions_update_own"
    ON public.portal_sessions FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "portal_sessions_delete_own" ON public.portal_sessions;
CREATE POLICY "portal_sessions_delete_own"
    ON public.portal_sessions FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- 6.7 application_logs
DROP POLICY IF EXISTS "application_logs_select_own" ON public.application_logs;
CREATE POLICY "application_logs_select_own"
    ON public.application_logs FOR SELECT
    USING ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "application_logs_insert_own" ON public.application_logs;
CREATE POLICY "application_logs_insert_own"
    ON public.application_logs FOR INSERT
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "application_logs_update_own" ON public.application_logs;
CREATE POLICY "application_logs_update_own"
    ON public.application_logs FOR UPDATE
    USING ((SELECT auth.uid()) = user_id)
    WITH CHECK ((SELECT auth.uid()) = user_id);

DROP POLICY IF EXISTS "application_logs_delete_own" ON public.application_logs;
CREATE POLICY "application_logs_delete_own"
    ON public.application_logs FOR DELETE
    USING ((SELECT auth.uid()) = user_id);

-- ============================================================================
-- 7. Supabase Storage Bucket & Policies (resumes/{user_id}/...)
-- ============================================================================
INSERT INTO storage.buckets (id, name, public)
VALUES ('resumes', 'resumes', FALSE)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "resumes_select_own_folder" ON storage.objects;
CREATE POLICY "resumes_select_own_folder"
    ON storage.objects FOR SELECT
    USING (
        bucket_id = 'resumes'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    );

DROP POLICY IF EXISTS "resumes_insert_own_folder" ON storage.objects;
CREATE POLICY "resumes_insert_own_folder"
    ON storage.objects FOR INSERT
    WITH CHECK (
        bucket_id = 'resumes'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    );

DROP POLICY IF EXISTS "resumes_update_own_folder" ON storage.objects;
CREATE POLICY "resumes_update_own_folder"
    ON storage.objects FOR UPDATE
    USING (
        bucket_id = 'resumes'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    )
    WITH CHECK (
        bucket_id = 'resumes'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    );

DROP POLICY IF EXISTS "resumes_delete_own_folder" ON storage.objects;
CREATE POLICY "resumes_delete_own_folder"
    ON storage.objects FOR DELETE
    USING (
        bucket_id = 'resumes'
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    );
