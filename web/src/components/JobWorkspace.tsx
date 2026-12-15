import { useEffect, useState } from "react";
import {
  Bookmark,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  Loader2,
  Mail,
  MapPin,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { supabase } from "../lib/supabase";
import { isBackendApiConfigured, tailorResumeViaBackend } from "../lib/api";
import {
  companyBadgeColor,
  formatAgeLabel,
  getExperienceBadge,
  jobApplyHref,
  sourceMeta,
  statusMeta,
  workModelMeta,
} from "../lib/jobHelpers";
import { OutreachDrawer } from "./OutreachDrawer";
import type { JobRecord, JobStatus, ScreeningAnswer, TailoredResumeRow } from "../types";

interface JobWorkspaceProps {
  job: JobRecord;
  userId: string;
  accessToken: string;
  initialTailored?: TailoredResumeRow | null;
  onJobUpdated: (updated: JobRecord) => void;
  onTailoredUpdated?: (jobId: string, row: TailoredResumeRow) => void;
  onClose?: () => void;
}

type WorkspaceTab = "overview" | "resume" | "outreach";

export function JobWorkspace({
  job,
  userId,
  accessToken,
  initialTailored,
  onJobUpdated,
  onTailoredUpdated,
  onClose,
}: JobWorkspaceProps) {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("overview");
  const [tailored, setTailored] = useState<TailoredResumeRow | null>(initialTailored || null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(
    initialTailored?.pdf_url || null
  );
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [tailoring, setTailoring] = useState(false);
  const [answers, setAnswers] = useState<ScreeningAnswer[]>([]);
  const [savingAnswers, setSavingAnswers] = useState(false);
  const [showOutreachDrawer, setShowOutreachDrawer] = useState(false);
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    setActiveTab("overview");
    setNotice(null);
    setAnswers(
      Array.isArray(job.evaluation_json?.screening_answers)
        ? job.evaluation_json.screening_answers
        : [
            { question: "Notice Period", answer: "" },
            { question: "Expected Compensation", answer: "" },
          ]
    );

    if (!supabase) return;
    let active = true;
    setLoadingPdf(true);

    async function loadResume() {
      const { data } = await supabase!
        .from("tailored_resumes")
        .select("*")
        .eq("user_id", userId)
        .eq("job_id", job.id)
        .maybeSingle();

      if (!active) return;
      if (data) {
        const row = data as TailoredResumeRow;
        setTailored(row);
        onTailoredUpdated?.(job.id, row);
        if (row.storage_path) {
          const { data: signed } = await supabase!.storage
            .from("resumes")
            .createSignedUrl(row.storage_path, 3600);
          if (active) setPdfPreviewUrl(signed?.signedUrl || row.pdf_url || null);
        } else {
          setPdfPreviewUrl(row.pdf_url);
        }
      } else {
        setTailored(null);
        setPdfPreviewUrl(null);
      }
      setLoadingPdf(false);
    }

    void loadResume();
    return () => {
      active = false;
    };
  }, [job.id, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleUpdateStatus(status: JobStatus) {
    if (!supabase) return;
    const { data, error } = await supabase
      .from("jobs")
      .update({ status })
      .eq("id", job.id)
      .eq("user_id", userId)
      .select()
      .single();
    if (!error && data) {
      onJobUpdated(data as JobRecord);
      setNotice({ type: "ok", text: `Marked as ${statusMeta(status).label}.` });
    }
  }

  async function handleSaveScreeningAnswers() {
    if (!supabase) return;
    setSavingAnswers(true);
    setNotice(null);
    try {
      const nextEval = {
        ...(job.evaluation_json || {}),
        screening_answers: answers.filter((a) => a.question.trim() || a.answer.trim()),
      };
      const { data, error } = await supabase
        .from("jobs")
        .update({ evaluation_json: nextEval })
        .eq("id", job.id)
        .eq("user_id", userId)
        .select()
        .single();
      if (error) throw error;
      onJobUpdated(data as JobRecord);
      setNotice({ type: "ok", text: "Screening notes saved." });
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to save screening notes.",
      });
    } finally {
      setSavingAnswers(false);
    }
  }

  async function handleTailorResume() {
    if (!isBackendApiConfigured()) {
      setNotice({
        type: "err",
        text: "Configure VITE_API_BASE_URL to generate tailored resume PDFs.",
      });
      return;
    }
    setTailoring(true);
    setNotice(null);
    try {
      const res = await tailorResumeViaBackend(accessToken, job.id);
      let nextUrl = res.pdf_url;
      if (!nextUrl && res.storage_path && supabase) {
        const { data: signed } = await supabase.storage
          .from("resumes")
          .createSignedUrl(res.storage_path, 3600);
        nextUrl = signed?.signedUrl || null;
      }
      setPdfPreviewUrl(nextUrl);

      if (supabase) {
        const { data: freshRow } = await supabase
          .from("tailored_resumes")
          .select("*")
          .eq("user_id", userId)
          .eq("job_id", job.id)
          .maybeSingle();
        if (freshRow) {
          const castRow = freshRow as TailoredResumeRow;
          setTailored(castRow);
          onTailoredUpdated?.(job.id, castRow);
        }
      }
      setActiveTab("resume");
      setNotice({
        type: "ok",
        text:
          typeof res.keyword_match_pct === "number"
            ? `Tailored single-page PDF ready (${res.keyword_match_pct}% JD keyword match).`
            : "Tailored single-page resume PDF compiled.",
      });
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to tailor resume.",
      });
    } finally {
      setTailoring(false);
    }
  }

  const wm = workModelMeta(job.work_model_tag);
  const st = statusMeta(job.status);
  const src = sourceMeta(job);
  const expBadge = getExperienceBadge(job);
  const applyHref = jobApplyHref(job);
  const matchedKeywords = tailored?.tailored_json?.matched_keywords || job.matched_skills || [];
  const missingKeywords = tailored?.tailored_json?.missing_keywords || job.missing_skills || [];
  const keywordMatchPct =
    typeof tailored?.tailored_json?.keyword_match_pct === "number"
      ? tailored.tailored_json.keyword_match_pct
      : null;

  return (
    <div className="flex flex-col h-full bg-white">
      {/* Header */}
      <div className="p-5 border-b border-slate-200 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3.5 min-w-0">
            <div
              className={`h-11 w-11 rounded-xl ${companyBadgeColor(
                job.company
              )} flex items-center justify-center font-bold text-base shrink-0 shadow-2xs`}
            >
              {(job.company || "?").slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-bold text-slate-900 leading-snug">{job.title}</h2>
                <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${st.cls}`}>
                  {st.label}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                <span className="font-semibold text-slate-800">{job.company}</span>
                {job.location && (
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="h-3.5 w-3.5 text-slate-400" />
                    {job.location}
                  </span>
                )}
                <span>Posted {formatAgeLabel(job.posted_at)}</span>
                <span className="text-slate-400">&middot; {src.label}</span>
              </div>
            </div>
          </div>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
              aria-label="Close job details"
            >
              <X className="h-5 w-5" />
            </button>
          )}
        </div>

        {/* Tags & Primary Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`rounded-md border px-2.5 py-1 text-xs font-medium ${wm.cls}`}>
              {wm.label}
            </span>
            {expBadge && (
              <span className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700">
                {expBadge}
              </span>
            )}
            {typeof job.fit_score === "number" && (
              <span className="rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-700">
                {job.fit_score}% Profile Match
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {applyHref && (
              <a
                href={applyHref}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 px-3.5 py-2 text-xs font-semibold text-white shadow-2xs"
              >
                Apply on Company Site
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
            <button
              type="button"
              onClick={() => void handleTailorResume()}
              disabled={tailoring}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-60 px-3 py-2 text-xs font-semibold text-slate-800 cursor-pointer"
            >
              {tailoring ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-600" />
              ) : (
                <FileText className="h-3.5 w-3.5 text-blue-600" />
              )}
              {tailoring ? "Tailoring..." : tailored ? "Re-Tailor Resume" : "Tailor Resume"}
            </button>
            <button
              type="button"
              onClick={() =>
                void handleUpdateStatus(job.status === "SHORTLISTED" ? "DISCOVERED" : "SHORTLISTED")
              }
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-2 text-xs font-medium cursor-pointer ${
                job.status === "SHORTLISTED"
                  ? "border-blue-300 bg-blue-50 text-blue-700"
                  : "border-slate-300 bg-white hover:bg-slate-50 text-slate-700"
              }`}
              title="Save job"
            >
              <Bookmark className="h-3.5 w-3.5" />
              {job.status === "SHORTLISTED" ? "Saved" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => void handleUpdateStatus("SUBMITTED")}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-2 text-xs font-medium text-slate-700 cursor-pointer"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
              Mark Applied
            </button>
          </div>
        </div>

        {/* Workspace Sub-tabs */}
        <div className="flex items-center gap-1 border-b border-slate-200 -mb-5 pt-1">
          {(
            [
              ["overview", "Job Overview"],
              ["resume", tailored ? "Tailored Resume PDF" : "Tailor Resume"],
              ["outreach", "Recruiter Outreach"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`px-3.5 py-2.5 text-xs font-semibold border-b-2 transition cursor-pointer ${
                activeTab === id
                  ? "border-blue-600 text-blue-700"
                  : "border-transparent text-slate-500 hover:text-slate-800"
              }`}
            >
              {label}
              {id === "resume" && keywordMatchPct !== null && (
                <span className="ml-1.5 rounded-full bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
                  {keywordMatchPct}%
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-slate-50/50">
        {notice && (
          <div
            className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2 ${
              notice.type === "ok"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                : "border-rose-200 bg-rose-50 text-rose-700"
            }`}
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{notice.text}</span>
          </div>
        )}

        {activeTab === "overview" && (
          <>
            {(job.fit_reasoning || job.matched_skills.length > 0 || job.missing_skills.length > 0) && (
              <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Role Match Breakdown
                  </h3>
                  {typeof job.fit_score === "number" && (
                    <span className="text-xs font-bold text-emerald-700">{job.fit_score}% Fit</span>
                  )}
                </div>
                {job.fit_reasoning && (
                  <p className="text-sm text-slate-700 leading-relaxed">{job.fit_reasoning}</p>
                )}
                {(job.matched_skills.length > 0 || job.missing_skills.length > 0) && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {job.matched_skills.map((skill) => (
                      <span
                        key={skill}
                        className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-xs font-medium text-emerald-800"
                      >
                        {skill}
                      </span>
                    ))}
                    {job.missing_skills.map((skill) => (
                      <span
                        key={skill}
                        className="rounded-md bg-slate-100 border border-slate-200 px-2 py-0.5 text-xs text-slate-600"
                      >
                        Gap: {skill}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Job Description
              </h3>
              <div className="text-sm text-slate-700 whitespace-pre-wrap leading-relaxed">
                {job.description || "No job description available."}
              </div>
            </div>

            {/* Application Notes / Screening Answers */}
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  Application Screening Notes
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAnswers((prev) => [...prev, { question: "", answer: "" }])}
                    className="inline-flex items-center gap-1 rounded-lg bg-slate-100 hover:bg-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 cursor-pointer"
                  >
                    <Plus className="h-3 w-3" /> Add Field
                  </button>
                  <button
                    type="button"
                    disabled={savingAnswers}
                    onClick={() => void handleSaveScreeningAnswers()}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-2.5 py-1 text-xs font-semibold text-white cursor-pointer"
                  >
                    {savingAnswers ? "Saving..." : "Save"}
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {answers.map((item, idx) => (
                  <div
                    key={idx}
                    className="rounded-lg bg-slate-50 border border-slate-200 p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <input
                        type="text"
                        placeholder="Question"
                        value={item.question}
                        onChange={(e) =>
                          setAnswers((prev) =>
                            prev.map((a, i) => (i === idx ? { ...a, question: e.target.value } : a))
                          )
                        }
                        className="w-full bg-transparent text-xs font-semibold text-slate-800 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setAnswers((prev) => prev.filter((_, i) => i !== idx))}
                        className="text-slate-400 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <input
                      type="text"
                      placeholder="Your note / answer..."
                      value={item.answer}
                      onChange={(e) =>
                        setAnswers((prev) =>
                          prev.map((a, i) => (i === idx ? { ...a, answer: e.target.value } : a))
                        )
                      }
                      className="w-full rounded-md bg-white border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:border-blue-600"
                    />
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {activeTab === "resume" && (
          <div className="space-y-4">
            {/* Keyword Match Coverage Card */}
            <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    ATS Keyword Coverage for {job.title}
                  </h3>
                  <p className="text-xs text-slate-500">
                    Compares technical terms from this JD against your tailored single-page resume.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleTailorResume()}
                    disabled={tailoring}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
                  >
                    {tailoring ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    {tailoring ? "Generating..." : pdfPreviewUrl ? "Regenerate PDF" : "Generate Tailored PDF"}
                  </button>
                  {pdfPreviewUrl && (
                    <a
                      href={pdfPreviewUrl}
                      target="_blank"
                      rel="noreferrer"
                      download={`${job.company}-${job.title}-Resume.pdf`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800"
                    >
                      <Download className="h-3.5 w-3.5" /> Download PDF
                    </a>
                  )}
                </div>
              </div>

              {keywordMatchPct !== null && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-700">Keyword Match Rate</span>
                    <span className="font-bold text-emerald-700">{keywordMatchPct}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full bg-emerald-600 rounded-full transition-all"
                      style={{ width: `${Math.min(100, Math.max(0, keywordMatchPct))}%` }}
                    />
                  </div>
                </div>
              )}

              {(matchedKeywords.length > 0 || missingKeywords.length > 0) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                  <div>
                    <div className="text-[11px] font-semibold text-emerald-700 mb-1.5">
                      Matched in Your Resume ({matchedKeywords.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {matchedKeywords.length === 0 ? (
                        <span className="text-xs text-slate-400">Generate PDF to compute keywords.</span>
                      ) : (
                        matchedKeywords.map((kw) => (
                          <span
                            key={kw}
                            className="rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-medium text-emerald-800"
                          >
                            {kw}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] font-semibold text-slate-600 mb-1.5">
                      JD Terms Not in Resume ({missingKeywords.length})
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {missingKeywords.length === 0 ? (
                        <span className="text-xs text-slate-400">All detected JD keywords covered.</span>
                      ) : (
                        missingKeywords.map((kw) => (
                          <span
                            key={kw}
                            className="rounded-md bg-slate-100 border border-slate-200 px-2 py-0.5 text-[11px] text-slate-600"
                          >
                            {kw}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* PDF Preview */}
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              {loadingPdf ? (
                <div className="py-16 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading resume preview...
                </div>
              ) : pdfPreviewUrl ? (
                <iframe
                  title="Tailored Resume PDF"
                  src={pdfPreviewUrl}
                  className="w-full h-[640px] rounded-lg border border-slate-200 bg-white"
                />
              ) : (
                <div className="py-16 text-center text-xs text-slate-500 space-y-2">
                  <FileText className="h-8 w-8 text-slate-400 mx-auto" />
                  <p className="font-medium text-slate-700">No tailored resume generated for this job yet.</p>
                  <p>Click <strong>Generate Tailored PDF</strong> above to match keywords from the JD and build a single-page PDF.</p>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "outreach" && (
          <div className="rounded-xl border border-slate-200 bg-white p-6 text-center space-y-3">
            <div className="h-10 w-10 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mx-auto">
              <Mail className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">Contact Recruiter or Hiring Manager</h3>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                Review and customize a concise outreach message, save it as Approved to Send, or open directly in Gmail compose.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowOutreachDrawer(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
            >
              <Mail className="h-3.5 w-3.5" /> Open Outreach Editor
            </button>
          </div>
        )}
      </div>

      <OutreachDrawer
        open={showOutreachDrawer}
        userId={userId}
        job={job}
        onClose={() => setShowOutreachDrawer(false)}
      />
    </div>
  );
}
