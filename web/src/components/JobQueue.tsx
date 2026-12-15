import { useEffect, useMemo, useState } from "react";
import {
  Archive,
  ArrowUpDown,
  Bookmark,
  CheckCircle2,
  CheckSquare,
  ExternalLink,
  FileCheck2,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import {
  companyBadgeColor,
  type ExpFilter,
  formatAgeLabel,
  getExperienceBadge,
  GLOBAL_TAGS,
  INDIA_TAGS,
  isWithinDays,
  jobApplyHref,
  matchesExperienceFilter,
  type SourceFilter,
  sourceMeta,
  statusMeta,
  workModelMeta,
} from "../lib/jobHelpers";
import { JobWorkspace } from "./JobWorkspace";
import type { JobRecord, JobStatus, TailoredResumeRow } from "../types";

interface JobQueueProps {
  jobs: JobRecord[];
  tailoredByJobId: Record<string, TailoredResumeRow>;
  loading: boolean;
  discovering: boolean;
  userId: string;
  accessToken: string;
  candidateName: string;
  onSelectJobMobile: (job: JobRecord) => void;
  onBulkUpdateStatus: (jobIds: string[], status: JobStatus) => Promise<void>;
  onJobUpdated: (updated: JobRecord) => void;
  onTailoredUpdated: (jobId: string, row: TailoredResumeRow) => void;
  onDiscoverLatest: () => Promise<void>;
}

type WorkFilter = "ALL" | "INDIA_LOCAL" | "INDIA_REMOTE" | "GLOBAL_REMOTE";
type SortMode = "BEST_FIT" | "NEWEST";

export function JobQueue({
  jobs,
  tailoredByJobId,
  loading,
  discovering,
  userId,
  accessToken,
  candidateName,
  onSelectJobMobile,
  onBulkUpdateStatus,
  onJobUpdated,
  onTailoredUpdated,
  onDiscoverLatest,
}: JobQueueProps) {
  const [search, setSearch] = useState("");
  const [workFilter, setWorkFilter] = useState<WorkFilter>("ALL");
  const [expFilter, setExpFilter] = useState<ExpFilter>("ALL");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("ALL");
  const [statusFilter, setStatusFilter] = useState<string>("ACTIVE");
  const [maxAgeDays, setMaxAgeDays] = useState<number>(15);
  const [onlyTailored, setOnlyTailored] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>("BEST_FIT");
  const [filtersOpenMobile, setFiltersOpenMobile] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (workFilter !== "ALL") count += 1;
    if (expFilter !== "ALL") count += 1;
    if (sourceFilter !== "ALL") count += 1;
    if (statusFilter !== "ACTIVE") count += 1;
    if (maxAgeDays !== 15) count += 1;
    if (onlyTailored) count += 1;
    return count;
  }, [workFilter, expFilter, sourceFilter, statusFilter, maxAgeDays, onlyTailored]);

  const visibleJobs = useMemo(() => {
    const query = search.trim().toLowerCase();

    return jobs
      .filter((job) => {
        if (!isWithinDays(job.posted_at, maxAgeDays)) return false;
        if (job.status === "INELIGIBLE" || job.work_model_tag === "INELIGIBLE") return false;

        if (statusFilter === "ACTIVE") {
          if (job.status === "ARCHIVED" || job.status === "EXPIRED" || job.status === "SKIPPED") {
            return false;
          }
        } else if (job.status !== statusFilter) {
          return false;
        }

        if (workFilter === "INDIA_LOCAL" && job.work_model_tag !== "INDIA_ONSITE_HYBRID") {
          return false;
        }
        if (workFilter === "INDIA_REMOTE" && job.work_model_tag !== "INDIA_REMOTE") {
          return false;
        }
        if (workFilter === "GLOBAL_REMOTE" && !GLOBAL_TAGS.includes(job.work_model_tag)) {
          return false;
        }

        if (!matchesExperienceFilter(job, expFilter)) return false;

        if (sourceFilter !== "ALL" && sourceMeta(job).key !== sourceFilter) {
          return false;
        }

        if (onlyTailored && !tailoredByJobId[job.id]) {
          return false;
        }

        if (query) {
          const hay = [
            job.title,
            job.company,
            job.location || "",
            job.matched_skills.join(" "),
            job.description || "",
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(query)) return false;
        }

        return true;
      })
      .sort((a, b) => {
        if (sortMode === "BEST_FIT") {
          const fitDiff = (b.fit_score ?? 0) - (a.fit_score ?? 0);
          if (fitDiff !== 0) return fitDiff;
        }
        const aTime = Date.parse(a.posted_at || a.discovered_at) || 0;
        const bTime = Date.parse(b.posted_at || b.discovered_at) || 0;
        return bTime - aTime;
      });
  }, [
    jobs,
    tailoredByJobId,
    search,
    workFilter,
    expFilter,
    sourceFilter,
    statusFilter,
    maxAgeDays,
    onlyTailored,
    sortMode,
  ]);

  useEffect(() => {
    if (visibleJobs.length === 0) {
      setActiveJobId(null);
      return;
    }
    if (!activeJobId || !visibleJobs.some((j) => j.id === activeJobId)) {
      setActiveJobId(visibleJobs[0].id);
    }
  }, [visibleJobs, activeJobId]);

  const activeJob = useMemo(
    () => visibleJobs.find((j) => j.id === activeJobId) || visibleJobs[0] || null,
    [visibleJobs, activeJobId]
  );

  const stats = useMemo(() => {
    const active = jobs.filter(
      (j) =>
        j.work_model_tag !== "INELIGIBLE" &&
        !["INELIGIBLE", "ARCHIVED", "EXPIRED", "SKIPPED"].includes(j.status)
    );
    return {
      total: active.length,
      india: active.filter((j) => INDIA_TAGS.includes(j.work_model_tag)).length,
      remote: active.filter((j) => GLOBAL_TAGS.includes(j.work_model_tag)).length,
      tailored: active.filter((j) => Boolean(tailoredByJobId[j.id])).length,
    };
  }, [jobs, tailoredByJobId]);

  function resetAllFilters() {
    setSearch("");
    setWorkFilter("ALL");
    setExpFilter("ALL");
    setSourceFilter("ALL");
    setStatusFilter("ACTIVE");
    setMaxAgeDays(15);
    setOnlyTailored(false);
  }

  function toggleOne(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllVisible() {
    if (visibleJobs.length > 0 && visibleJobs.every((j) => selectedIds.has(j.id))) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleJobs.map((j) => j.id)));
    }
  }

  async function runBulk(status: JobStatus) {
    if (selectedIds.size === 0) return;
    setBulkBusy(true);
    try {
      await onBulkUpdateStatus(Array.from(selectedIds), status);
      setSelectedIds(new Set());
    } finally {
      setBulkBusy(false);
    }
  }

  return (
    <div className="space-y-3 sm:space-y-4">
      {/* Search + Mobile Filter Toggle + Crawl Bar */}
      <div className="rounded-xl border border-slate-200 bg-white p-3 sm:p-4 shadow-2xs space-y-3">
        <div className="flex flex-col md:flex-row gap-2.5">
          <div className="relative flex-1">
            <Search className="h-4 w-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search roles, companies, React, Node.js, Bengaluru..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full rounded-lg bg-slate-50 border border-slate-300 pl-9 pr-3 py-2 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
            />
          </div>

          {/* Mobile Action Strip: Filters toggle, Sort, Crawl */}
          <div className="flex items-center justify-between gap-2 md:hidden">
            <button
              type="button"
              onClick={() => setFiltersOpenMobile((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold cursor-pointer ${
                filtersOpenMobile || activeFilterCount > 0
                  ? "border-blue-600 bg-blue-50 text-blue-700"
                  : "border-slate-300 bg-white text-slate-700"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>Filters</span>
              {activeFilterCount > 0 && (
                <span className="rounded-full bg-blue-600 text-white px-1.5 py-0.2 text-[10px]">
                  {activeFilterCount}
                </span>
              )}
            </button>

            <div className="inline-flex items-center gap-1 rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs text-slate-700">
              <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" />
              <select
                aria-label="Sort Jobs"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="bg-transparent font-medium focus:outline-none"
              >
                <option value="BEST_FIT">Best Match</option>
                <option value="NEWEST">Newest First</option>
              </select>
            </div>

            <button
              type="button"
              disabled={discovering}
              onClick={() => void onDiscoverLatest()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 px-3 py-2 text-xs font-semibold text-white cursor-pointer ml-auto"
            >
              {discovering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{discovering ? "Crawling..." : "Crawl"}</span>
            </button>
          </div>
        </div>

        {/* Structured Filters Grid: Collapsible on Mobile, Always Open on Desktop */}
        <div className={`${filtersOpenMobile ? "block" : "hidden"} md:block pt-2 md:pt-0 border-t md:border-t-0 border-slate-100`}>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            <label className="block space-y-1">
              <span className="md:hidden text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Location
              </span>
              <select
                aria-label="Work Mode"
                value={workFilter}
                onChange={(e) => setWorkFilter(e.target.value as WorkFilter)}
                className="w-full rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value="ALL">All Locations</option>
                <option value="INDIA_LOCAL">India Onsite / Hybrid</option>
                <option value="INDIA_REMOTE">India Remote</option>
                <option value="GLOBAL_REMOTE">Global Remote</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="md:hidden text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Experience
              </span>
              <select
                aria-label="Experience Level"
                value={expFilter}
                onChange={(e) => setExpFilter(e.target.value as ExpFilter)}
                className="w-full rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value="ALL">All (≤2 yrs &amp; Freshers)</option>
                <option value="INTERN_FRESHER">Intern / Fresher Only</option>
                <option value="ZERO_TO_TWO">0–2 Years</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="md:hidden text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Posted
              </span>
              <select
                aria-label="Posted Within"
                value={maxAgeDays}
                onChange={(e) => setMaxAgeDays(Number(e.target.value))}
                className="w-full rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value={1}>Last 24 hours</option>
                <option value={3}>Last 3 days</option>
                <option value={7}>Last 7 days</option>
                <option value={15}>Last 15 days</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="md:hidden text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Source
              </span>
              <select
                aria-label="Job Source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
                className="w-full rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value="ALL">All Sources</option>
                <option value="ATS">Direct Company ATS</option>
                <option value="REMOTE">Global Remote Feeds</option>
                <option value="BOARD">Job Boards</option>
              </select>
            </label>

            <label className="block space-y-1">
              <span className="md:hidden text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                Status
              </span>
              <select
                aria-label="Status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="w-full rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs font-medium text-slate-700 focus:outline-none focus:border-blue-600"
              >
                <option value="ACTIVE">All Active</option>
                <option value="DISCOVERED">New</option>
                <option value="SHORTLISTED">Saved</option>
                <option value="SUBMITTED">Applied</option>
                <option value="ARCHIVED">Archived</option>
              </select>
            </label>

            <div className="hidden md:flex items-center gap-1 rounded-lg bg-white border border-slate-300 px-2.5 py-2 text-xs text-slate-700">
              <ArrowUpDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
              <select
                aria-label="Sort"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                className="w-full bg-transparent font-medium focus:outline-none"
              >
                <option value="BEST_FIT">Best Match</option>
                <option value="NEWEST">Newest First</option>
              </select>
            </div>
          </div>

          {activeFilterCount > 0 && (
            <div className="mt-2.5 flex justify-end md:hidden">
              <button
                type="button"
                onClick={resetAllFilters}
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                Reset filters
              </button>
            </div>
          )}
        </div>

        {/* Bottom Stats & Quick Actions Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-slate-600">
            <span>
              <strong className="text-slate-900">{visibleJobs.length}</strong> roles
            </span>
            <span className="text-slate-300">&bull;</span>
            <span>{stats.india} India</span>
            <span className="text-slate-300">&bull;</span>
            <span>{stats.remote} Global</span>
            <button
              type="button"
              onClick={() => setOnlyTailored((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
                onlyTailored
                  ? "border-blue-600 bg-blue-50 text-blue-700"
                  : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
              }`}
            >
              <FileCheck2 className="h-3 w-3" />
              PDFs ({stats.tailored})
            </button>
          </div>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={toggleAllVisible}
              className="inline-flex items-center gap-1.5 font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
            >
              {visibleJobs.length > 0 && visibleJobs.every((j) => selectedIds.has(j.id)) ? (
                <CheckSquare className="h-4 w-4 text-blue-600" />
              ) : (
                <Square className="h-4 w-4 text-slate-400" />
              )}
              <span>Select all</span>
            </button>

            <button
              type="button"
              disabled={discovering}
              onClick={() => void onDiscoverLatest()}
              className="hidden md:inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
            >
              {discovering ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {discovering ? "Crawling Boards..." : "Crawl Latest Jobs"}
            </button>
          </div>
        </div>
      </div>

      {/* Bulk Action Strip */}
      {selectedIds.size > 0 && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-blue-900">{selectedIds.size} selected</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulk("SHORTLISTED")}
              className="inline-flex items-center gap-1 rounded-lg bg-white border border-blue-200 hover:bg-blue-100 px-2.5 py-1.5 font-semibold text-blue-800 cursor-pointer"
            >
              <Bookmark className="h-3.5 w-3.5" /> Save
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulk("SUBMITTED")}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1.5 font-semibold text-white cursor-pointer"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> Applied
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => void runBulk("ARCHIVED")}
              className="inline-flex items-center gap-1 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 px-2.5 py-1.5 font-medium text-slate-700 cursor-pointer"
            >
              <Archive className="h-3.5 w-3.5" /> Archive
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="px-2 py-1 text-slate-500 hover:text-slate-800 cursor-pointer"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Split-Pane Portal */}
      {loading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-12 text-center text-sm text-slate-500">
          Loading job listings...
        </div>
      ) : visibleJobs.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 sm:p-12 text-center space-y-2.5">
          <p className="text-sm font-semibold text-slate-800">No jobs match your current filters.</p>
          <p className="text-xs text-slate-500">
            Broaden your filters or click <strong>Crawl Latest Jobs</strong> to fetch new openings.
          </p>
          {activeFilterCount > 0 && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="inline-flex items-center rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              Clear All Filters
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Left Rail: Job Cards */}
          <div className="lg:col-span-5 xl:col-span-4 space-y-2.5 lg:max-h-[calc(100vh-240px)] lg:overflow-y-auto lg:pr-1">
            {visibleJobs.map((job) => {
              const checked = selectedIds.has(job.id);
              const isActive = activeJob?.id === job.id;
              const wm = workModelMeta(job.work_model_tag);
              const st = statusMeta(job.status);
              const expBadge = getExperienceBadge(job);
              const tailoredRow = tailoredByJobId[job.id];
              const applyHref = jobApplyHref(job);

              return (
                <div
                  key={job.id}
                  onClick={() => {
                    setActiveJobId(job.id);
                    if (window.innerWidth < 1024) {
                      onSelectJobMobile(job);
                    }
                  }}
                  className={`rounded-xl border p-3.5 transition cursor-pointer bg-white space-y-2.5 ${
                    isActive
                      ? "border-blue-600 ring-1 ring-blue-600 shadow-xs"
                      : "border-slate-200 hover:border-slate-300"
                  }`}
                >
                  {/* Top Row: Avatar + Title/Company + Fit Badge */}
                  <div className="flex items-start gap-3">
                    <div
                      className={`h-9 w-9 rounded-lg ${companyBadgeColor(
                        job.company
                      )} flex items-center justify-center font-bold text-sm shrink-0`}
                    >
                      {(job.company || "?").slice(0, 1).toUpperCase()}
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="text-sm font-bold text-slate-900 leading-snug line-clamp-2">
                          {job.title}
                        </h3>
                        {typeof job.fit_score === "number" && (
                          <span className="shrink-0 text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-md px-1.5 py-0.5">
                            {job.fit_score}%
                          </span>
                        )}
                      </div>

                      <div className="mt-0.5 text-xs font-medium text-slate-700 truncate">
                        {job.company}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                        {job.location && (
                          <span className="inline-flex items-center gap-1 truncate max-w-[190px]">
                            <MapPin className="h-3 w-3 text-slate-400 shrink-0" />
                            {job.location}
                          </span>
                        )}
                        <span>&bull; {formatAgeLabel(job.posted_at)}</span>
                      </div>
                    </div>
                  </div>

                  {/* Badges Row */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${wm.cls}`}>
                      {wm.label}
                    </span>
                    {expBadge && (
                      <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-medium text-slate-600">
                        {expBadge}
                      </span>
                    )}
                    {job.status !== "DISCOVERED" && (
                      <span className={`rounded-md border px-2 py-0.5 text-[10px] font-medium ${st.cls}`}>
                        {st.label}
                      </span>
                    )}
                    {tailoredRow && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                        <FileCheck2 className="h-3 w-3" />
                        PDF Ready
                      </span>
                    )}
                  </div>

                  {/* Card Footer: Select checkbox + Direct Apply on Mobile */}
                  <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleOne(job.id);
                      }}
                      className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-500 hover:text-blue-600 cursor-pointer"
                      aria-label={`Select ${job.title}`}
                    >
                      {checked ? (
                        <CheckSquare className="h-3.5 w-3.5 text-blue-600" />
                      ) : (
                        <Square className="h-3.5 w-3.5 text-slate-400" />
                      )}
                      <span>{checked ? "Selected" : "Select"}</span>
                    </button>

                    <div className="flex items-center gap-3 lg:hidden">
                      <span className="text-[11px] font-semibold text-blue-600">
                        Tailor &amp; Details
                      </span>
                      {applyHref && (
                        <a
                          href={applyHref}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-700 hover:text-blue-700"
                        >
                          Apply <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right Pane: Desktop Reader & Resume Studio */}
          <div className="hidden lg:block lg:col-span-7 xl:col-span-8 rounded-xl border border-slate-200 bg-white overflow-hidden shadow-2xs h-[calc(100vh-240px)]">
            {activeJob && (
              <JobWorkspace
                job={activeJob}
                userId={userId}
                accessToken={accessToken}
                candidateName={candidateName}
                initialTailored={tailoredByJobId[activeJob.id] || null}
                onJobUpdated={onJobUpdated}
                onTailoredUpdated={onTailoredUpdated}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
