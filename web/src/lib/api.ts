import type { CandidateProfileJson, IngestionResponse } from "../types";

const API_BASE = ((import.meta.env.VITE_API_BASE_URL as string | undefined) || "").replace(/\/$/, "");

export function isBackendApiConfigured(): boolean {
  return Boolean(API_BASE);
}

async function authedFetch<T>(path: string, accessToken: string, init: RequestInit): Promise<T> {
  if (!API_BASE) {
    throw new Error("VITE_API_BASE_URL is not configured.");
  }
  const resp = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.headers || {}),
    },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (parsed.error) throw new Error(parsed.error);
    } catch (inner) {
      if (inner instanceof Error && inner.message && text.includes(inner.message)) {
        throw inner;
      }
    }
    throw new Error(text || `API request failed (${resp.status})`);
  }
  return (await resp.json()) as T;
}

/**
 * Send captured Google OAuth provider_refresh_token to the backend so it is
 * Fernet-encrypted with TOKEN_ENCRYPTION_KEY and stored in user_integrations.
 */
export async function syncGoogleRefreshToken(
  accessToken: string,
  payload: {
    provider_refresh_token: string;
    provider_email?: string | null;
    scopes?: string[];
  }
): Promise<{ connected: boolean }> {
  return authedFetch<{ connected: boolean }>("/integrations/google-token", accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function parseResumeViaBackend(
  accessToken: string,
  file: File
): Promise<{ profile: CandidateProfileJson; resume_storage_path?: string }> {
  const form = new FormData();
  form.append("file", file);
  return authedFetch<{ profile: CandidateProfileJson; resume_storage_path?: string }>(
    "/profile/parse-resume",
    accessToken,
    { method: "POST", body: form }
  );
}

export async function ingestTier1Url(
  accessToken: string,
  url: string
): Promise<IngestionResponse> {
  return authedFetch<IngestionResponse>("/ingest/url", accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
}

export async function ingestTier2Text(
  accessToken: string,
  rawText: string,
  savedUrl?: string | null
): Promise<IngestionResponse> {
  return authedFetch<IngestionResponse>("/ingest/text", accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ raw_text: rawText, saved_url: savedUrl || null }),
  });
}

export async function ingestTier3Screenshots(
  accessToken: string,
  files: File[],
  savedUrl?: string | null
): Promise<IngestionResponse> {
  const form = new FormData();
  files.slice(0, 3).forEach((file) => form.append("screenshots", file));
  if (savedUrl) {
    form.append("saved_url", savedUrl);
  }
  return authedFetch<IngestionResponse>("/ingest/screenshots", accessToken, {
    method: "POST",
    body: form,
  });
}

export interface TailorResumeResponse {
  storage_path: string;
  pdf_url: string | null;
  tailoring_mode?: string;
  matched_keywords?: string[];
  missing_keywords?: string[];
  keyword_match_pct?: number;
}

export interface TailorResumeOptions {
  custom_instructions?: string;
  extra_keywords?: string[];
  save_extra_keywords?: boolean;
}

export async function tailorResumeViaBackend(
  accessToken: string,
  jobId: string,
  options?: TailorResumeOptions
): Promise<TailorResumeResponse> {
  return authedFetch<TailorResumeResponse>(
    `/jobs/${jobId}/tailor`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options || {}),
    }
  );
}

export interface TailorFromJdPayload extends TailorResumeOptions {
  jd_text: string;
  role_title?: string;
}

export interface TailorFromJdResponse {
  pdf_base64: string;
  candidate_name: string;
  role_title: string;
  tailoring_mode?: string;
  matched_keywords: string[];
  missing_keywords: string[];
  keyword_match_pct: number;
  metrics?: Record<string, unknown>;
}

export async function tailorResumeFromJdViaBackend(
  accessToken: string,
  payload: TailorFromJdPayload
): Promise<TailorFromJdResponse> {
  return authedFetch<TailorFromJdResponse>("/resume/tailor-jd", accessToken, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export async function triggerDiscoveryViaBackend(
  accessToken: string,
  options?: { search_query?: string; max_evaluations?: number }
): Promise<{ evaluated_count: number; persisted_count: number; stats: Record<string, unknown> }> {
  return authedFetch<{ evaluated_count: number; persisted_count: number; stats: Record<string, unknown> }>(
    "/jobs/discover",
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options || { max_evaluations: 15 }),
    }
  );
}
