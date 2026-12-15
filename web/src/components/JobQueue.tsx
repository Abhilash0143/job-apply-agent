import { useMemo, useState } from "react";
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
} from "lucide-react";
import type { JobRecord, JobStatus, WorkModelTag } from "../types";

interface JobQueueProps {
  jobs: JobRecord[];
  loading: boolean;
  onSelectJob: (job: JobRecord) => void;
  onBulkUpdateStatus: (jobIds: string[], status: JobStatus) => Promise<void>;
}

type WorkFilter = "ALL" | "INDIA_LOCAL" | "GLOBAL_REMOTE";

const INDIA_TAGS: WorkModelTag[] = ["INDIA_ONSITE_HYBRID", "INDIA_REMOTE"];
const GLOBAL_TAGS: WorkModelTag[] = ["GLOBAL_REMOTE_CONTRACT", "VISA_RELOCATION"];

const MAX_AGE_MS = 15 * 24 * 60 * 60 * 1000;

function formatAgeLabel(postedAt: string | null): string {
  if (!postedAt) return "Recent";
  const ts = Date.parse(postedAt);
  if (Number.isNaN(ts)) return "Recent";
  const diffHours = Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60)));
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
      return "bg-slate-800 text-slate-300 border-slate-700";
  }
}

export function JobQueue({ jobs, loading, onSelectJob, onBulkUpdateStatus }: JobQueueProps) {
  const [search, setSearch] = useState("");
  const [workFilter, setWorkFilter] = useState<WorkFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<string>("ACTIVE");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [busyBulk, setBusyBulk] = useState(false);

  const visibleJobs = useMemo(() => {
    const q = search.trim().toLowerCase();

    return jobs
      .filter((job) => {
        // Hide unapplied SHORTLISTED / DISCOVERED roles older than 15 days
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
        if (q) {
          const hay = `${job.title} ${job.company} ${job.location || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        // Strict 15-day newest-first sort (posted_at DESC)
        const ta = a.posted_at ? Date.parse(a.posted_at) : Date.parse(a.discovered_at);
        const tb = b.posted_at ? Date.parse(b.posted_at) : Date.parse(b.discovered_at);
        return tb - ta;
      });
  }, [jobs, search, workFilter, statusFilter]);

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

  return (
    <div className="space-y-4 pb-24">
      {/* Search + Filters */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-3">
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search role, company, or city..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 pl-9 pr-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-xs font-medium text-slate-200 focus:outline-none focus:border-indigo-500"
          >
            <option value="ACTIVE">Active Pipeline</option>
            <option value="SHORTLISTED">Shortlisted</option>
            <option value="QUEUED">Queued</option>
            <option value="AUTH_REQUIRED">Auth Required</option>
            <option value="READY_TO_SUBMIT">Ready to Submit</option>
            <option value="SUBMITTED">Submitted</option>
            <option value="DISCOVERED">Discovered</option>
            <option value="ARCHIVED">Archived</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                ["ALL", "All Eligible"],
                ["INDIA_LOCAL", "India Local"],
                ["GLOBAL_REMOTE", "Global Remote"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setWorkFilter(key)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                  workFilter === key
                    ? "bg-indigo-600 text-white"
                    : "bg-slate-800/80 text-slate-300 hover:bg-slate-800"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={toggleSelectAllVisible}
            className="inline-flex items-center gap-1.5 text-xs text-slate-300 hover:text-white cursor-pointer"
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

      {/* Job Cards */}
      {loading ? (
        <div className="text-center py-12 text-sm text-slate-400">Loading your job queue...</div>
      ) : visibleJobs.length === 0 ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-8 text-center space-y-2">
          <Sparkles className="h-7 w-7 text-indigo-400 mx-auto" />
          <p className="text-sm font-medium text-slate-200">No matching fresh jobs (&le;15 days)</p>
          <p className="text-xs text-slate-400">
            Use Quick Tailor (+) to ingest a URL, JD text, or screenshot, or adjust your filters.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleJobs.map((job) => {
            const badge = workModelBadge(job.work_model_tag);
            const BadgeIcon = badge.icon;
            const checked = selectedIds.has(job.id);

            return (
              <div
                key={job.id}
                className={`rounded-2xl border p-4 transition flex items-start gap-3 ${
                  checked
                    ? "border-indigo-500/60 bg-indigo-950/20"
                    : "border-slate-800 bg-slate-900/70 hover:border-slate-700"
                }`}
              >
                <button
                  type="button"
                  aria-label={`Select ${job.title}`}
                  onClick={() => toggleSelect(job.id)}
                  className="mt-0.5 text-slate-400 hover:text-indigo-400 cursor-pointer shrink-0"
                >
                  {checked ? (
                    <CheckSquare className="h-5 w-5 text-indigo-400" />
                  ) : (
                    <Square className="h-5 w-5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onSelectJob(job)}
                  className="flex-1 text-left min-w-0 cursor-pointer"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-sm sm:text-base font-semibold text-white truncate">
                        {job.title}
                      </h3>
                      <p className="text-xs text-slate-300 mt-0.5">
                        {job.company}
                        {job.location ? ` · ${job.location}` : ""}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {job.fit_score !== null && (
                        <span className="rounded-lg bg-slate-800 border border-slate-700 px-2 py-0.5 text-xs font-semibold text-emerald-300">
                          {job.fit_score}% Fit
                        </span>
                      )}
                      <span
                        className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(
                          job.status
                        )}`}
                      >
                        {job.status.replace(/_/g, " ")}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 mt-2.5 text-[11px]">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-medium ${badge.cls}`}
                    >
                      <BadgeIcon className="h-3 w-3" />
                      {badge.label}
                    </span>
                    <span className="inline-flex items-center gap-1 text-slate-400">
                      <Clock className="h-3 w-3" />
                      {formatAgeLabel(job.posted_at)}
                    </span>
                    <span className="text-slate-500 uppercase">{job.source}</span>
                    {job.canonical_url && (
                      <span className="inline-flex items-center gap-0.5 text-indigo-400">
                        <ExternalLink className="h-3 w-3" /> Link
                      </span>
                    )}
                  </div>
                </button>
              </div>
            );
          })}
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
