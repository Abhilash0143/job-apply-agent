export type WorkModelTag =
  | "INDIA_ONSITE_HYBRID"
  | "INDIA_REMOTE"
  | "GLOBAL_REMOTE_CONTRACT"
  | "VISA_RELOCATION"
  | "INELIGIBLE";

export type JobStatus =
  | "DISCOVERED"
  | "SHORTLISTED"
  | "QUEUED"
  | "IN_PROGRESS"
  | "AUTH_REQUIRED"
  | "READY_TO_SUBMIT"
  | "SUBMITTED"
  | "FAILED"
  | "SKIPPED"
  | "INELIGIBLE"
  | "EXPIRED"
  | "FALLBACK_REQUIRED"
  | "ARCHIVED";

export type OutreachStatus = "DRAFTED" | "APPROVED_TO_SEND" | "SENT" | "FAILED" | "SKIPPED";

export interface ExperienceItem {
  company: string;
  title: string;
  location: string | null;
  start_date: string | null;
  end_date: string | null;
  is_current: boolean | null;
  highlights: string[];
}

export interface EducationItem {
  institution: string;
  degree: string | null;
  field_of_study: string | null;
  start_date: string | null;
  end_date: string | null;
  gpa: string | null;
}

export interface ProjectItem {
  name: string;
  description: string | null;
  tech_stack: string[];
  url: string | null;
  highlights: string[];
}

export interface CandidateProfileJson {
  full_name: string | null;
  email: string | null;
  phone: string | null;
  location: string | null;
  headline: string | null;
  summary: string | null;
  years_of_experience: number | null;
  skills: string[];
  target_roles: string[];
  preferred_locations: string[];
  work_authorization: string | null;
  notice_period: string | null;
  linkedin_url: string | null;
  github_url: string | null;
  portfolio_url: string | null;
  experience: ExperienceItem[];
  education: EducationItem[];
  projects: ProjectItem[];
  certifications: string[];
  languages: string[];
  screening_preferences?: Record<string, string>;
}

export interface CandidateProfileRow {
  id: string;
  user_id: string;
  email: string | null;
  full_name: string | null;
  profile_json: CandidateProfileJson;
  resume_filename: string | null;
  resume_storage_path: string | null;
  is_active: boolean;
  parsed_at: string | null;
  updated_at: string;
}

export interface ScreeningAnswer {
  question: string;
  answer: string;
}

export interface JobRecord {
  id: string;
  user_id: string;
  title: string;
  company: string;
  location: string | null;
  description: string | null;
  canonical_url: string | null;
  apply_url: string | null;
  saved_url: string | null;
  source: string;
  source_tier: string;
  is_direct_ats: boolean;
  job_fingerprint: string;
  posted_at: string | null;
  discovered_at: string;
  eligible_from_india: boolean;
  work_model_tag: WorkModelTag;
  fit_score: number | null;
  fit_reasoning: string | null;
  matched_skills: string[];
  missing_skills: string[];
  evaluation_json: {
    screening_answers?: ScreeningAnswer[];
    [key: string]: unknown;
  };
  status: JobStatus;
  created_at: string;
  updated_at: string;
}

export interface TailoredResumeRow {
  id: string;
  user_id: string;
  job_id: string;
  tailored_json: {
    matched_keywords?: string[];
    missing_keywords?: string[];
    keyword_match_pct?: number;
    custom_instructions?: string | null;
    added_keywords?: string[];
    [key: string]: unknown;
  };
  html_content: string | null;
  storage_path: string | null;
  pdf_url: string | null;
  version: number;
  updated_at: string;
}

export interface OutreachEmailRow {
  id: string;
  user_id: string;
  job_id: string;
  tailored_resume_id: string | null;
  recipient_name: string | null;
  recipient_title: string | null;
  recipient_email: string | null;
  contact_source: string | null;
  subject: string;
  body: string;
  gmail_draft_id: string | null;
  gmail_message_id: string | null;
  status: OutreachStatus;
  sent_at: string | null;
  error_message: string | null;
  created_at: string;
}

export interface SharedScreenshotRecord {
  name: string;
  type: string;
  buffer: ArrayBuffer;
}

export interface SharedPayload {
  id?: number;
  title: string;
  text: string;
  url: string;
  screenshots: SharedScreenshotRecord[];
  receivedAt: string;
}

export interface IngestionResponse {
  status: "INGESTED" | "FALLBACK_REQUIRED";
  tier: "tier1_url" | "tier2_text" | "tier3_vision";
  saved_url: string | null;
  reason?: string | null;
  parsed_job?: {
    title: string | null;
    company: string | null;
    location: string | null;
    description: string | null;
    apply_url: string | null;
    eligible_from_india: boolean;
    work_model_tag: WorkModelTag;
  } | null;
}
