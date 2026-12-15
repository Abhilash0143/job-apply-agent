import { useEffect, useMemo, useState } from "react";
import {
  CheckSquare,
  Square,
  Search,
  MapPin,
  Globe2,
  Clock,
  Send,
  Archive,
  ExternalLink,
  Sparkles,
  Building2,
  CheckCircle2,
  FileText,
  SlidersHorizontal,
  ArrowUpDown,
  ShieldCheck,
} from "lucide-react";
import type { JobRecord, JobStatus, WorkModelTag } from "../types";

interface JobQueueProps {
  jobs: JobRecord[];
  loading: boolean;
  accessToken: string;
  onSelectJob: (job: JobRecord) => void;
  onBulkUpdateStatus: (jobIds: string[], status: JobStatus) => Promise<void>;
  onApplyWithAgent?: (job: JobRecord) => Promise<{ launched: boolean; message: string }>;
}

type WorkFilter = "ALL" | "INDIA_LOCAL" | "GLOBAL_REMOTE";
type SortMode = "NEWEST" | "BEST_FIT";

const INDIA_TAGS: WorkModelTag[] = ["INDIA_ONSITE_HYBRID", "INDIA_REMOTE"];
const GLOBAL_TAGS: WorkModelTag[] = ["GLOBAL_REMOTE_CONTRACT", "VISA_RELOCATION"];
const MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;

const AVATAR_COLORS = [
  "from-indigo-500 to-violet-600",
  "from-emerald-500 to-teal-600",
  "from-sky-500 to-blue-600",
  "from-amber-500 to-orange-600",
  "from-rose-500 to-pink-600",
  "from-cyan-500 to-indigo-600",
];

function companyColor(company: string): string {
  let hash = 0;
  for (let i = 0; i < company.length; i += 1) {
    hash = (hash * 31 + company.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function formatAgeLabel(postedAt: string | null): string {
  if (!postedAt) return "Recent";
  const ts = Date.parse(postedAt);
  if (Number.isNaN(ts)) return "Recent";
  const diffHours = Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60)));
  if (diffHours < 1) return "Just now";
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

function isWithin15Days(postedAt: string | null): boolean {
  if (!postedAt) return true;
  const ts = Date.parse(postedAt);
  if (Number.isNaN(ts)) return true;
  return Date.now() - ts <= MAX_AGE_MS;
}

function workModelBadge(tag: WorkModelTag) {
  if (tag === "INDIA_ONSITE_HYBRID" || tag === "INDIA_REMOTE") {
    return {
      label: tag === "INDIA_REMOTE" ? "India Remote" : "India Local",
      cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
      icon: MapPin,
    };
  }
  if (tag === "GLOBAL_REMOTE_CONTRACT") {
    return {
      label: "Global Remote",
      cls: "bg-sky-500/15 text-sky-300 border-sky-500/30",
      icon: Globe2,
    };
  }
  if (tag === "VISA_RELOCATION") {
    return {
      label: "Visa / Relocation",
      cls: "bg-violet-500/15 text-violet-300 border-violet-500/30",
      icon: Globe2,
    };
  }
  return {
    label: "Ineligible",
    cls: "bg-rose-500/15 text-rose-300 border-rose-500/30",
    icon: Globe2,
  };
}

function fitBadgeStyle(score: number | null): string {
  if (score === null) return "bg-slate-800 text-slate-300 border-slate-700";
  if (score >= 70) return "bg-emerald-500/15 text-emerald-300 border-emerald-500/35";
  if (score >= 50) return "bg-amber-500/15 text-amber-300 border-amber-500/35";
  return "bg-slate-800 text-slate-300 border-slate-700";
}

function statusPillClass(status: JobStatus): string {
  switch (status) {
    case "QUEUED":
      return "bg-indigo-500/20 text-indigo-300 border-indigo-500/30";
    case "READY_TO_SUBMIT":
      return "bg-amber-500/20 text-amber-300 border-amber-500/30";
    case "AUTH_REQUIRED":
      return "bg-rose-500/20 text-rose-300 border-rose-500/30";
    case "SUBMITTED":
      return "bg-emerald-500/20 text-emerald-300 border-emerald-500/30";
    case "SHORTLISTED":
      return "bg-cyan-500/20 text-cyan-300 border-cyan-500/30";
    default:
      return "bg-slate-800/90 text-slate-300 border-slate-700";
  }
}

export function JobQueue({
  jobs,
  loading,
  onSelectJob,
  onBulkUpdateStatus,
  onApplyWithAgent,
}: JobQueueProps) {
  const [search, setSearch] = useState("");
  const [workFilter, setWorkFilter] = useState<WorkFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<string>("ACTIVE");
  const [minFit, setMinFit] = useState<number>(0);
  const [sortMode, setSortMode] = useState<SortMode>("BEST_FIT");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [previewJobId, setPreviewJobId] = useState<string | null>(null);
  const [busyBulk, setBusyBulk] = useState(false);
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [agentNotice, setAgentNotice] = useState<{ launched: boolean; text: string } | null>(null);

  const statsSummary = useMemo(() => {
    const active = jobs.filter(
      (j) =>
        j.status !== "INELIGIBLE" &&
        j.status !== "EXPIRED" &&
        j.status !== "ARCHIVED" &&
        !((j.status === "SHORTLISTED" || j.status === "DISCOVERED") && !isWithin15Days(j.posted_at))
    );
    return {
      freshTotal: active.length,
      shortlisted: active.filter((j) => j.status === "SHORTLISTED").length,
      queued: active.filter((j) => j.status === "QUEUED").length,
      ready: active.filter((j) => j.status === "READY_TO_SUBMIT").length,
      submitted: active.filter((j) => j.status === "SUBMITTED").length,
    };
  }, [jobs]);

  const visibleJobs = useMemo(() => {
    const q = search.trim().toLowerCase();

    return jobs
      .filter((job) => {
        if (
          (job.status === "SHORTLISTED" || job.status === "DISCOVERED") &&
          !isWithin15Days(job.posted_at)
        ) {
          return false;
        }
        if (job.status === "EXPIRED" || job.status === "INELIGIBLE" || job.status === "ARCHIVED") {
          return statusFilter === job.status;
        }
        if (statusFilter !== "ACTIVE" && statusFilter !== "ALL" && job.status !== statusFilter) {
          return false;
        }
        if (workFilter === "INDIA_LOCAL" && !INDIA_TAGS.includes(job.work_model_tag)) {
          return false;
        }
        if (workFilter === "GLOBAL_REMOTE" && !GLOBAL_TAGS.includes(job.work_model_tag)) {
          return false;
        }
        if (minFit > 0 && (job.fit_score ?? 0) < minFit) {
          return false;
        }
        if (q) {
          const skillsStr = (job.matched_skills || []).join(" ");
          const hay = `${job.title} ${job.company} ${job.location || ""} ${skillsStr}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortMode === "BEST_FIT") {
          const diff = (b.fit_score ?? 0) - (a.fit_score ?? 0);
          if (diff !== 0) return diff;
        }
        const ta = a.posted_at ? Date.parse(a.posted_at) : Date.parse(a.discovered_at);
        const tb = b.posted_at ? Date.parse(b.posted_at) : Date.parse(b.discovered_at);
        return tb - ta;
      });
  }, [jobs, search, workFilter, statusFilter, minFit, sortMode]);

  useEffect(() => {
    if (visibleJobs.length === 0) {
      setPreviewJobId(null);
      return;
    }
    if (!previewJobId || !visibleJobs.some((j) => j.id === previewJobId)) {
      setPreviewJobId(visibleJobs[0].id);
    }
  }, [visibleJobs, previewJobId]);

  const activePreviewJob = useMemo(
    () => visibleJobs.find((j) => j.id === previewJobId) || null,
    [visibleJobs, previewJobId]
  );

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSelectAllVisible() {
    if (visibleJobs.length > 0 && visibleJobs.every((j) => selectedIds.has(j.id))) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleJobs.map((j) => j.id)));
    }
  }

  async function handleBulk(status: JobStatus) {
    if (selectedIds.size === 0) return;
    setBusyBulk(true);
    try {
      await onBulkUpdateStatus(Array.from(selectedIds), status);
      setSelectedIds(new Set());
    } finally {
      setBusyBulk(false);
    }
  }

  function handleCardClick(job: JobRecord) {
    setPreviewJobId(job.id);
    // On mobile/tablet (<1024px), open full modal immediately
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      onSelectJob(job);
    }
  }

  return (
    <div className="space-y-4 pb-24">
      {/* Job Board KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
        {[
          { label: "Fresh Jobs (≤15d)", value: statsSummary.freshTotal, filter: "ACTIVE", accent: "text-white" },
          { label: "Shortlisted", value: statsSummary.shortlisted, filter: "SHORTLISTED", accent: "text-cyan-300" },
          { label: "Queued", value: statsSummary.queued, filter: "QUEUED", accent: "text-indigo-300" },
          { label: "Ready to Submit", value: statsSummary.ready, filter: "READY_TO_SUBMIT", accent: "text-amber-300" },
          { label: "Submitted", value: statsSummary.submitted, filter: "SUBMITTED", accent: "text-emerald-300" },
        ].map((kpi) => (
          <button
            key={kpi.label}
            type="button"
            onClick={() => setStatusFilter(kpi.filter)}
            className={`rounded-2xl border px-3.5 py-2.5 text-left transition cursor-pointer ${
              statusFilter === kpi.filter
                ? "border-indigo-500/60 bg-indigo-950/30"
                : "border-slate-800/90 bg-slate-900/60 hover:border-slate-700"
            }`}
          >
            <div className={`text-lg font-bold leading-tight ${kpi.accent}`}>{kpi.value}</div>
            <div className="text-[11px] text-slate-400 mt-0.5 truncate">{kpi.label}</div>
          </button>
        ))}
      </div>

      {/* Job Board Filter Toolbar */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-3.5 space-y-3">
        <div className="flex flex-col md:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search titles, React, Node.js, companies, Bengaluru..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 pl-10 pr-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1.5 rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-300">
              <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Status Filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="bg-transparent text-xs font-medium text-slate-200 focus:outline-none"
              >
                <option value="ACTIVE" className="bg-slate-900">All Active</option>
                <option value="SHORTLISTED" className="bg-slate-900">Shortlisted</option>
                <option value="QUEUED" className="bg-slate-900">Queued</option>
                <option value="AUTH_REQUIRED" className="bg-slate-900">Auth Required</option>
                <option value="READY_TO_SUBMIT" className="bg-slate-900">Ready to Submit</option>
                <option value="SUBMITTED" className="bg-slate-900">Submitted</option>
                <option value="DISCOVERED" className="bg-slate-900">Discovered</option>
                <option value="ARCHIVED" className="bg-slate-900">Archived</option>
              </select>
            </div>

            <div className="inline-flex items-center gap-1.5 rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs text-slate-300">
              <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Sort Mode"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="bg-transparent text-xs font-medium text-slate-200 focus:outline-none"
              >
                <option value="BEST_FIT" className="bg-slate-900">Best Match</option>
                <option value="NEWEST" className="bg-slate-900">Newest (≤15d)</option>
              </select>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["ALL", "All Locations"],
                ["INDIA_LOCAL", "India Local"],
                ["GLOBAL_REMOTE", "Global Remote"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setWorkFilter(key)}
                className={`rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  workFilter === key
                    ? "bg-indigo-600 text-white shadow-sm"
                    : "bg-slate-800/80 text-slate-300 hover:bg-slate-800"
                }`}
              >
                {label}
              </button>
            ))}

            <span className="text-slate-700 mx-1">|</span>

            {[0, 50, 70].map((score) => (
              <button
                key={score}
                type="button"
                onClick={() => setMinFit(score)}
                className={`rounded-xl px-2.5 py-1.5 text-xs font-medium transition cursor-pointer ${
                  minFit === score
                    ? "bg-emerald-600/25 border border-emerald-500/40 text-emerald-200"
                    : "bg-slate-800/60 text-slate-400 hover:text-slate-200"
                }`}
              >
                {score === 0 ? "Any Fit %" : `${score}%+ Fit`}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={toggleSelectAllVisible}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 hover:text-white cursor-pointer"
          >
            {visibleJobs.length > 0 && visibleJobs.every((j) => selectedIds.has(j.id)) ? (
              <CheckSquare className="h-4 w-4 text-indigo-400" />
            ) : (
              <Square className="h-4 w-4 text-slate-500" />
            )}
            Select All ({visibleJobs.length})
          </button>
        </div>
      </div>

      {/* Main Split-Pane Job Board */}
      {loading ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/50 py-16 text-center text-sm text-slate-400">
          Loading fresh jobs from your pipeline...
        </div>
      ) : visibleJobs.length === 0 ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-10 text-center space-y-2.5">
          <Sparkles className="h-8 w-8 text-indigo-400 mx-auto" />
          <p className="text-sm font-semibold text-slate-100">No matching fresh jobs (&le;15 days)</p>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            Try resetting filters, lowering Fit %, or click <strong>Quick Tailor</strong> to ingest
            any job URL, JD text, or screenshot.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left Feed Column */}
          <div className="lg:col-span-5 space-y-2.5 lg:max-h-[calc(100vh-250px)] lg:overflow-y-auto lg:pr-1">
            {visibleJobs.map((job) => {
              const badge = workModelBadge(job.work_model_tag);
              const BadgeIcon = badge.icon;
              const checked = selectedIds.has(job.id);
              const isPreviewed = activePreviewJob?.id === job.id;

              return (
                <div
                  key={job.id}
                  className={`rounded-2xl border p-3.5 transition flex items-start gap-3 ${
                    isPreviewed
                      ? "border-indigo-500 bg-indigo-950/25 shadow-md"
                      : checked
                        ? "border-indigo-500/50 bg-slate-900/90"
                        : "border-slate-800/90 bg-slate-900/65 hover:border-slate-700 hover:bg-slate-900/90"
                  }`}
                >
                  <button
                    type="button"
                    aria-label={`Select ${job.title}`}
                    onClick={() => toggleSelect(job.id)}
                    className="mt-1 text-slate-400 hover:text-indigo-400 cursor-pointer shrink-0"
                  >
                    {checked ? (
                      <CheckSquare className="h-4.5 w-4.5 text-indigo-400" />
                    ) : (
                      <Square className="h-4.5 w-4.5" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleCardClick(job)}
                    className="flex-1 text-left min-w-0 cursor-pointer"
                  >
                    <div className="flex items-start gap-3">
                      <div
                        className={`h-10 w-10 rounded-xl bg-gradient-to-br ${companyColor(
                          job.company
                        )} flex items-center justify-center text-white font-bold text-sm shrink-0 shadow-sm`}
                      >
                        {(job.company || "?").charAt(0).toUpperCase()}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="text-sm font-semibold text-white leading-snug line-clamp-2">
                            {job.title}
                          </h3>
                          {job.fit_score !== null && (
                            <span
                              className={`shrink-0 rounded-lg border px-2 py-0.5 text-[11px] font-bold ${fitBadgeStyle(
                                job.fit_score
                              )}`}
                            >
                              {job.fit_score}%
                            </span>
                          )}
                        </div>

                        <p className="text-xs text-slate-300 mt-0.5 truncate">
                          {job.company}
                          {job.location ? ` · ${job.location}` : ""}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 mt-2.5 text-[11px]">
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium ${badge.cls}`}
                      >
                        <BadgeIcon className="h-3 w-3" />
                        {badge.label}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 font-medium ${statusPillClass(
                          job.status
                        )}`}
                      >
                        {job.status.replace(/_/g, " ")}
                      </span>
                      <span className="inline-flex items-center gap-1 text-slate-400 ml-auto">
                        <Clock className="h-3 w-3" />
                        {formatAgeLabel(job.posted_at)}
                      </span>
                    </div>

                    {job.matched_skills.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-2">
                        {job.matched_skills.slice(0, 3).map((skill) => (
                          <span
                            key={skill}
                            className="rounded-md bg-slate-800/90 border border-slate-700/70 px-1.5 py-0.5 text-[10px] text-slate-300"
                          >
                            {skill}
                          </span>
                        ))}
                        {job.matched_skills.length > 3 && (
                          <span className="text-[10px] text-slate-500 px-1 py-0.5">
                            +{job.matched_skills.length - 3}
                          </span>
                        )}
                      </div>
                    )}
                  </button>
                </div>
              );
            })}
          </div>

          {/* Desktop Right-Pane Sticky Job Preview (LinkedIn / Wellfound style) */}
          <div className="hidden lg:block lg:col-span-7 sticky top-20">
            {activePreviewJob ? (
              <div className="rounded-2xl border border-slate-800 bg-slate-900/80 overflow-hidden shadow-xl flex flex-col max-h-[calc(100vh-250px)]">
                {/* Preview Header */}
                <div className="p-5 border-b border-slate-800 bg-slate-900 space-y-3">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div
                        className={`h-12 w-12 rounded-2xl bg-gradient-to-br ${companyColor(
                          activePreviewJob.company
                        )} flex items-center justify-center text-white font-bold text-lg shrink-0 shadow`}
                      >
                        {(activePreviewJob.company || "?").charAt(0).toUpperCase()}
                      </div>
                      <div className="min-w-0">
                        <h2 className="text-lg font-bold text-white leading-snug">
                          {activePreviewJob.title}
                        </h2>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300 mt-1">
                          <span className="inline-flex items-center gap-1 font-medium text-slate-200">
                            <Building2 className="h-3.5 w-3.5 text-slate-400" />
                            {activePreviewJob.company}
                          </span>
                          {activePreviewJob.location && (
                            <span>· {activePreviewJob.location}</span>
                          )}
                          <span>· {formatAgeLabel(activePreviewJob.posted_at)}</span>
                          {activePreviewJob.is_direct_ats && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-indigo-500/15 border border-indigo-500/30 px-2 py-0.5 text-[10px] font-semibold text-indigo-300">
                              <ShieldCheck className="h-3 w-3" /> Direct ATS
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {activePreviewJob.fit_score !== null && (
                      <div
                        className={`shrink-0 rounded-xl border px-3 py-1.5 text-center ${fitBadgeStyle(
                          activePreviewJob.fit_score
                        )}`}
                      >
                        <div className="text-base font-extrabold leading-none">
                          {activePreviewJob.fit_score}%
                        </div>
                        <div className="text-[10px] uppercase tracking-wider mt-0.5 opacity-80">
                          Match
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Primary Action Bar */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={launchingId === activePreviewJob.id}
                      onClick={async () => {
                        setLaunchingId(activePreviewJob.id);
                        setAgentNotice(null);
                        try {
                          await onBulkUpdateStatus([activePreviewJob.id], "QUEUED");
                          if (onApplyWithAgent) {
                            const res = await onApplyWithAgent(activePreviewJob);
                            setAgentNotice({ launched: res.launched, text: res.message });
                          }
                        } finally {
                          setLaunchingId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white transition cursor-pointer"
                    >
                      <Send className="h-3.5 w-3.5" />
                      {launchingId === activePreviewJob.id
                        ? "Starting AI Agent..."
                        : "Apply with AI Agent"}
                    </button>

                    <button
                      type="button"
                      onClick={() => onSelectJob(activePreviewJob)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-100 transition cursor-pointer"
                    >
                      <FileText className="h-3.5 w-3.5 text-indigo-400" />
                      Tailor PDF, Q&amp;A &amp; Outreach
                    </button>

                    {(activePreviewJob.apply_url || activePreviewJob.canonical_url) && (
                      <a
                        href={activePreviewJob.apply_url || activePreviewJob.canonical_url || "#"}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 hover:border-slate-500 px-3 py-2 text-xs font-medium text-slate-200 transition"
                      >
                        <ExternalLink className="h-3.5 w-3.5" /> Apply Link
                      </a>
                    )}
                  </div>

                  {agentNotice && (
                    <div
                      className={`rounded-xl border px-3 py-2 text-xs ${
                        agentNotice.launched
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                          : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                      }`}
                    >
                      {agentNotice.text}
                    </div>
                  )}
                </div>

                {/* Preview Body */}
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  {activePreviewJob.fit_reasoning && (
                    <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5 space-y-2">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                        <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                        Why this role fits / Eligibility
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        {activePreviewJob.fit_reasoning}
                      </p>

                      {(activePreviewJob.matched_skills.length > 0 ||
                        activePreviewJob.missing_skills.length > 0) && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {activePreviewJob.matched_skills.map((skill) => (
                            <span
                              key={skill}
                              className="rounded-md bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] text-emerald-300"
                            >
                              ✓ {skill}
                            </span>
                          ))}
                          {activePreviewJob.missing_skills.slice(0, 4).map((skill) => (
                            <span
                              key={skill}
                              className="rounded-md bg-slate-800 border border-slate-700 px-2 py-0.5 text-[11px] text-slate-400"
                            >
                              {skill}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                      About the Role
                    </h4>
                    <div className="text-xs sm:text-sm text-slate-300 whitespace-pre-line leading-relaxed">
                      {activePreviewJob.description || "No job description available."}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Multi-select floating action bar */}
      {selectedIds.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-indigo-500/40 bg-slate-900/95 backdrop-blur px-4 py-3 shadow-2xl flex items-center justify-between gap-3">
          <span className="text-xs font-semibold text-white">{selectedIds.size} selected</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busyBulk}
              onClick={() => void handleBulk("ARCHIVED")}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
            >
              <Archive className="h-3.5 w-3.5" /> Archive
            </button>
            <button
              type="button"
              disabled={busyBulk}
              onClick={() => void handleBulk("QUEUED")}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 px-3.5 py-1.5 text-xs font-semibold text-white cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" /> Queue Selected
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
