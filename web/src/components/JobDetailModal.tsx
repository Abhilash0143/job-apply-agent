import { useEffect, useState } from "react";
import {
  X,
  FileText,
  ExternalLink,
  Mail,
  Plus,
  Trash2,
  Save,
  Send,
  Sparkles,
  Loader2,
  CheckCircle2,
} from "lucide-react";
import { supabase } from "../lib/supabase";
import { isBackendApiConfigured, launchLocalApply, tailorResumeViaBackend } from "../lib/api";
import { OutreachDrawer } from "./OutreachDrawer";
import type { JobRecord, JobStatus, ScreeningAnswer, TailoredResumeRow } from "../types";

interface JobDetailModalProps {
  job: JobRecord | null;
  userId: string;
  accessToken: string;
  onClose: () => void;
  onJobUpdated: (updated: JobRecord) => void;
}

export function JobDetailModal({
  job,
  userId,
  accessToken,
  onClose,
  onJobUpdated,
}: JobDetailModalProps) {
  const [tailored, setTailored] = useState<TailoredResumeRow | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [answers, setAnswers] = useState<ScreeningAnswer[]>([]);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [tailoring, setTailoring] = useState(false);
  const [launchingApply, setLaunchingApply] = useState(false);
  const [savingAnswers, setSavingAnswers] = useState(false);
  const [showOutreach, setShowOutreach] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!job || !supabase) return;
    let active = true;
    setNotice(null);
    setAnswers(
      Array.isArray(job.evaluation_json?.screening_answers)
        ? job.evaluation_json.screening_answers
        : [
            { question: "Notice Period", answer: "" },
            { question: "Expected Compensation", answer: "" },
          ]
    );

    async function loadTailoredResume() {
      setLoadingPdf(true);
      setPdfPreviewUrl(null);
      const { data } = await supabase!
        .from("tailored_resumes")
        .select("*")
        .eq("user_id", userId)
        .eq("job_id", job!.id)
        .maybeSingle();

      if (!active) return;
      if (data) {
        const row = data as TailoredResumeRow;
        setTailored(row);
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
      }
      setLoadingPdf(false);
    }

    void loadTailoredResume();
    return () => {
      active = false;
    };
  }, [job, userId]);

  if (!job) return null;

  async function handleSaveScreeningAnswers() {
    if (!supabase || !job) return;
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
      setNotice("Screening answers saved.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed to save screening answers.");
    } finally {
      setSavingAnswers(false);
    }
  }

  async function handleUpdateStatus(status: JobStatus) {
    if (!supabase || !job) return;
    const { data, error } = await supabase
      .from("jobs")
      .update({ status })
      .eq("id", job.id)
      .eq("user_id", userId)
      .select()
      .single();
    if (!error && data) {
      onJobUpdated(data as JobRecord);
      setNotice(`Job marked as ${status.replace(/_/g, " ")}.`);
    }
  }

  async function handleApplyWithAgent() {
    if (!job) return;
    setLaunchingApply(true);
    try {
      await handleUpdateStatus("QUEUED");
      const res = await launchLocalApply(accessToken, job.id);
      setNotice(res.message);
    } finally {
      setLaunchingApply(false);
    }
  }

  async function handleTailorNow() {
    if (!job) return;
    if (!isBackendApiConfigured()) {
      setNotice("Set VITE_API_BASE_URL or run `python main.py --stage tailor` to compile tailored PDFs.");
      return;
    }
    setTailoring(true);
    setNotice(null);
    try {
      const res = await tailorResumeViaBackend(accessToken, job.id);
      if (res.pdf_url) {
        setPdfPreviewUrl(res.pdf_url);
      } else if (res.storage_path && supabase) {
        const { data: signed } = await supabase.storage
          .from("resumes")
          .createSignedUrl(res.storage_path, 3600);
        setPdfPreviewUrl(signed?.signedUrl || null);
      }
      setNotice("Tailored single-page PDF compiled and uploaded.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed to tailor resume.");
    } finally {
      setTailoring(false);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-40 flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-xs">
        <div className="w-full max-w-5xl max-h-[92vh] rounded-2xl border border-slate-800 bg-slate-950 flex flex-col overflow-hidden shadow-2xl">
          {/* Header */}
          <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-800 bg-slate-900/60">
            <div className="min-w-0">
              <h2 className="text-base sm:text-lg font-bold text-white truncate">{job.title}</h2>
              <p className="text-xs text-slate-300 mt-0.5">
                {job.company}
                {job.location ? ` · ${job.location}` : ""} ·{" "}
                <span className="text-indigo-300 font-medium">{job.work_model_tag}</span>
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer shrink-0"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Left column: Job description & Screening Answer Editor */}
            <div className="space-y-4">
              {notice && (
                <div className="rounded-xl border border-indigo-500/40 bg-indigo-500/10 px-3.5 py-2 text-xs text-indigo-200 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{notice}</span>
                </div>
              )}

              {job.fit_reasoning && (
                <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3.5 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-white">Fit &amp; Eligibility Analysis</span>
                    {job.fit_score !== null && (
                      <span className="font-bold text-emerald-300">{job.fit_score}% Fit</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-300 leading-relaxed">{job.fit_reasoning}</p>
                  {job.matched_skills.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {job.matched_skills.map((s) => (
                        <span
                          key={s}
                          className="rounded-md bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] text-emerald-300"
                        >
                          {s}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Screening Answer Editor */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                    Screening Answer Editor
                  </h3>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setAnswers((prev) => [...prev, { question: "", answer: "" }])
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2 py-1 text-[11px] text-slate-200 cursor-pointer"
                    >
                      <Plus className="h-3 w-3" /> Add Q&amp;A
                    </button>
                    <button
                      type="button"
                      disabled={savingAnswers}
                      onClick={() => void handleSaveScreeningAnswers()}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                    >
                      <Save className="h-3 w-3" /> {savingAnswers ? "Saving" : "Save"}
                    </button>
                  </div>
                </div>

                <div className="space-y-2.5">
                  {answers.map((item, idx) => (
                    <div key={idx} className="rounded-lg bg-slate-950 border border-slate-800 p-2.5 space-y-2">
                      <div className="flex items-center gap-2">
                        <input
                          placeholder="Screening question..."
                          value={item.question}
                          onChange={(e) =>
                            setAnswers((prev) =>
                              prev.map((a, i) => (i === idx ? { ...a, question: e.target.value } : a))
                            )
                          }
                          className="flex-1 bg-transparent text-xs font-medium text-white focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setAnswers((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="text-rose-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <textarea
                        rows={2}
                        placeholder="Your verified answer..."
                        value={item.answer}
                        onChange={(e) =>
                          setAnswers((prev) =>
                            prev.map((a, i) => (i === idx ? { ...a, answer: e.target.value } : a))
                          )
                        }
                        className="w-full rounded-lg bg-slate-900 border border-slate-800 px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                  ))}
                </div>
              </div>

              {/* Job Description */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-300">
                  Job Description
                </h3>
                <p className="text-xs text-slate-300 whitespace-pre-line leading-relaxed max-h-64 overflow-y-auto">
                  {job.description || "No job description available."}
                </p>
              </div>
            </div>

            {/* Right column: Embedded PDF Resume Preview */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 flex flex-col min-h-[420px] overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <FileText className="h-4 w-4 text-indigo-400" />
                  <span className="text-xs font-semibold text-white">
                    Tailored Resume Preview {tailored ? `(v${tailored.version})` : ""}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={tailoring}
                    onClick={() => void handleTailorNow()}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                  >
                    {tailoring ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    Tailor PDF
                  </button>
                  {pdfPreviewUrl && (
                    <a
                      href={pdfPreviewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] text-slate-200"
                    >
                      <ExternalLink className="h-3 w-3" /> Open
                    </a>
                  )}
                </div>
              </div>

              <div className="flex-1 bg-slate-950 flex flex-col items-center justify-center">
                {notice && (
                  <div className="w-full px-4 py-2.5 bg-indigo-500/15 border-b border-indigo-500/30 text-xs text-indigo-100">
                    {notice}
                  </div>
                )}
                {loadingPdf ? (
                  <div className="flex items-center gap-2 text-xs text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin" /> Loading PDF preview...
                  </div>
                ) : pdfPreviewUrl ? (
                  <iframe
                    title="Tailored Resume PDF Preview"
                    src={pdfPreviewUrl}
                    className="w-full h-full min-h-[460px] border-0 bg-white"
                  />
                ) : (
                  <div className="text-center p-6 space-y-2">
                    <FileText className="h-8 w-8 text-slate-600 mx-auto" />
                    <p className="text-xs text-slate-400">
                      No tailored PDF generated for this role yet. Click <strong>Tailor PDF</strong>{" "}
                      or run the tailoring stage.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Footer actions */}
          <div className="px-5 py-3.5 border-t border-slate-800 bg-slate-900/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {(job.apply_url || job.canonical_url) && (
                <a
                  href={job.apply_url || job.canonical_url || "#"}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-medium text-slate-100"
                >
                  <ExternalLink className="h-3.5 w-3.5" /> Open Posting
                </a>
              )}
              <button
                type="button"
                onClick={() => setShowOutreach(true)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-semibold text-indigo-300 cursor-pointer"
              >
                <Mail className="h-3.5 w-3.5" /> Outreach Drawer
              </button>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleUpdateStatus("SUBMITTED")}
                className="rounded-xl bg-emerald-600/20 border border-emerald-500/40 hover:bg-emerald-600/30 px-3 py-2 text-xs font-semibold text-emerald-300 cursor-pointer"
              >
                Mark Submitted
              </button>
              <button
                type="button"
                disabled={launchingApply}
                onClick={() => void handleApplyWithAgent()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
              >
                {launchingApply ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                {launchingApply ? "Starting Agent..." : "Apply with AI Agent"}
              </button>
            </div>
          </div>
        </div>
      </div>

      <OutreachDrawer
        open={showOutreach}
        userId={userId}
        job={job}
        onClose={() => setShowOutreach(false)}
      />
    </>
  );
}
