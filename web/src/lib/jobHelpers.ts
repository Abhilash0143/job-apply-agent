import type { JobRecord, JobStatus, WorkModelTag } from "../types";

export const INDIA_TAGS: WorkModelTag[] = ["INDIA_ONSITE_HYBRID", "INDIA_REMOTE"];
export const GLOBAL_TAGS: WorkModelTag[] = ["GLOBAL_REMOTE_CONTRACT", "VISA_RELOCATION"];
export const MAX_AGE_DAYS = 15;

export type ExpFilter = "ALL" | "INTERN_FRESHER" | "ZERO_TO_TWO";
export type SourceFilter = "ALL" | "ATS" | "BOARD" | "REMOTE";

const BADGE_PALETTES = [
  "bg-blue-600 text-white",
  "bg-emerald-600 text-white",
  "bg-slate-800 text-white",
  "bg-amber-600 text-white",
  "bg-teal-600 text-white",
  "bg-rose-600 text-white",
];

export function companyBadgeColor(company: string): string {
  let hash = 0;
  for (let i = 0; i < company.length; i += 1) {
    hash = (hash * 31 + company.charCodeAt(i)) | 0;
  }
  return BADGE_PALETTES[Math.abs(hash) % BADGE_PALETTES.length];
}

export function formatAgeLabel(postedAt: string | null): string {
  if (!postedAt) return "Recent";
  const ts = Date.parse(postedAt);
  if (Number.isNaN(ts)) return "Recent";
  const diffHours = Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60)));
  if (diffHours < 1) return "Just now";
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

export function isWithinDays(postedAt: string | null, days: number): boolean {
  if (!postedAt) return true;
  const ts = Date.parse(postedAt);
  if (Number.isNaN(ts)) return true;
  return Date.now() - ts <= days * 24 * 60 * 60 * 1000;
}

export function workModelMeta(tag: WorkModelTag): { label: string; cls: string } {
  switch (tag) {
    case "INDIA_REMOTE":
      return {
        label: "India Remote",
        cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
      };
    case "INDIA_ONSITE_HYBRID":
      return {
        label: "India Onsite / Hybrid",
        cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
      };
    case "GLOBAL_REMOTE_CONTRACT":
      return {
        label: "Global Remote",
        cls: "bg-blue-50 text-blue-700 border-blue-200",
      };
    case "VISA_RELOCATION":
      return {
        label: "Visa / Relocation",
        cls: "bg-amber-50 text-amber-800 border-amber-200",
      };
    default:
      return {
        label: "Ineligible",
        cls: "bg-rose-50 text-rose-700 border-rose-200",
      };
  }
}

export function statusMeta(status: JobStatus): { label: string; cls: string } {
  switch (status) {
    case "SHORTLISTED":
      return { label: "Saved", cls: "bg-blue-50 text-blue-700 border-blue-200" };
    case "SUBMITTED":
      return { label: "Applied", cls: "bg-emerald-50 text-emerald-700 border-emerald-200" };
    case "ARCHIVED":
    case "SKIPPED":
      return { label: "Archived", cls: "bg-slate-100 text-slate-600 border-slate-200" };
    case "QUEUED":
    case "IN_PROGRESS":
    case "READY_TO_SUBMIT":
      return { label: "In Progress", cls: "bg-amber-50 text-amber-800 border-amber-200" };
    case "DISCOVERED":
    default:
      return { label: "New", cls: "bg-slate-100 text-slate-700 border-slate-200" };
  }
}

export function sourceMeta(job: JobRecord): { key: "ATS" | "BOARD" | "REMOTE"; label: string } {
  if (job.is_direct_ats || job.source_tier === "direct_ats") {
    return { key: "ATS", label: "Direct ATS" };
  }
  if (job.source_tier === "remote_feed") {
    return { key: "REMOTE", label: "Remote Feed" };
  }
  return { key: "BOARD", label: "Job Board" };
}

export function getExperienceBadge(job: JobRecord): string | null {
  const title = (job.title || "").toLowerCase();
  const desc = (job.description || "").slice(0, 1200).toLowerCase();
  if (/\b(intern|internship|trainee|apprentice)\b/.test(title)) {
    return "Internship";
  }
  if (/\b(fresher|graduate|entry[- ]level|junior|jr\.|associate)\b/.test(title)) {
    return "Entry Level (0–2 yrs)";
  }
  if (/\b0\s*[-–to]+\s*[12]\s*\+?\s*years?\b|\bfresher\b/.test(desc)) {
    return "0–2 Years";
  }
  return null;
}

export function matchesExperienceFilter(job: JobRecord, expFilter: ExpFilter): boolean {
  if (expFilter === "ALL") return true;
  const badge = getExperienceBadge(job);
  const title = (job.title || "").toLowerCase();
  if (expFilter === "INTERN_FRESHER") {
    return badge === "Internship" || /\b(intern|fresher|graduate|trainee|apprentice|entry)\b/.test(title);
  }
  return true;
}

export function jobApplyHref(job: JobRecord): string | null {
  const url = job.apply_url || job.canonical_url || job.saved_url;
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  return `https://${url}`;
}

export function isManualImportedJob(job: JobRecord): boolean {
  return (
    (job.source || "").startsWith("manual_") ||
    ["tier1_url", "tier2_text", "tier3_vision"].includes(job.source_tier || "")
  );
}

export function base64ToPdfBlobUrl(pdfBase64: string): string {
  const binary = window.atob(pdfBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/pdf" });
  return URL.createObjectURL(blob);
}

function sanitizeFilenamePart(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

export function buildResumePdfFilename(candidateName: string | null | undefined, company: string): string {
  const namePart = sanitizeFilenamePart(candidateName || "Candidate", "Candidate");
  const companyPart = sanitizeFilenamePart(company || "Company", "Company");
  return `${namePart}_${companyPart}.pdf`;
}

export async function downloadPdfWithFilename(url: string, filename: string): Promise<void> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

