import { useEffect, useState } from "react";
import { CheckCircle2, FileText } from "lucide-react";
import { isBackendApiConfigured, tailorResumeFromJdViaBackend } from "../lib/api";
import {
  base64ToPdfBlobUrl,
  buildResumePdfFilename,
  downloadPdfWithFilename,
} from "../lib/jobHelpers";
import { KeywordMatchPanel } from "./KeywordMatchPanel";
import { ProgressLoader } from "./ProgressLoader";

interface StandaloneTailorPageProps {
  accessToken: string;
  candidateName: string;
}

export function StandaloneTailorPage({
  accessToken,
  candidateName,
}: StandaloneTailorPageProps) {
  const [roleTitle, setRoleTitle] = useState("");
  const [jdText, setJdText] = useState("");
  const [customInstructions, setCustomInstructions] = useState("");
  const [selectedExtraKeywords, setSelectedExtraKeywords] = useState<string[]>([]);
  const [saveAddedToProfile, setSaveAddedToProfile] = useState(false);

  const [busy, setBusy] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [pdfBlobUrl, setPdfBlobUrl] = useState<string | null>(null);
  const [matchedKeywords, setMatchedKeywords] = useState<string[]>([]);
  const [missingKeywords, setMissingKeywords] = useState<string[]>([]);
  const [keywordMatchPct, setKeywordMatchPct] = useState<number | null>(null);
  const [resolvedRoleLabel, setResolvedRoleLabel] = useState<string>("Tailored_Resume");
  const [notice, setNotice] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    return () => {
      if (pdfBlobUrl) URL.revokeObjectURL(pdfBlobUrl);
    };
  }, [pdfBlobUrl]);

  function toggleExtraKeyword(kw: string) {
    setSelectedExtraKeywords((prev) =>
      prev.includes(kw) ? prev.filter((item) => item !== kw) : [...prev, kw]
    );
  }

  function addCustomKeyword(kw: string) {
    if (!selectedExtraKeywords.some((k) => k.toLowerCase() === kw.toLowerCase())) {
      setSelectedExtraKeywords((prev) => [...prev, kw]);
    }
  }

  async function handleGenerate() {
    if (jdText.trim().length < 60) {
      setNotice({
        type: "err",
        text: "Paste at least 60 characters of the job description to tailor a resume.",
      });
      return;
    }
    if (!isBackendApiConfigured()) {
      setNotice({
        type: "err",
        text: "VITE_API_BASE_URL is not configured.",
      });
      return;
    }

    setBusy(true);
    setNotice(null);
    try {
      const res = await tailorResumeFromJdViaBackend(accessToken, {
        jd_text: jdText.trim(),
        role_title: roleTitle.trim() || undefined,
        custom_instructions: customInstructions.trim() || undefined,
        extra_keywords: selectedExtraKeywords.length > 0 ? selectedExtraKeywords : undefined,
        save_extra_keywords: saveAddedToProfile,
      });

      const nextUrl = base64ToPdfBlobUrl(res.pdf_base64);
      setPdfBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return nextUrl;
      });
      setMatchedKeywords(res.matched_keywords || []);
      setMissingKeywords(res.missing_keywords || []);
      setKeywordMatchPct(
        typeof res.keyword_match_pct === "number" ? res.keyword_match_pct : null
      );
      setResolvedRoleLabel(res.role_title || roleTitle.trim() || "Tailored");
      setSelectedExtraKeywords([]);
      setNotice({
        type: "ok",
        text: `Tailored single-page PDF generated (${res.keyword_match_pct}% JD keyword match). Nothing was added to your Jobs list.`,
      });
    } catch (err) {
      setNotice({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to generate tailored resume.",
      });
    } finally {
      setBusy(false);
    }
  }

  const downloadFilename = buildResumePdfFilename(candidateName, resolvedRoleLabel);

  async function handleDownload() {
    if (!pdfBlobUrl) return;
    setDownloadingPdf(true);
    try {
      await downloadPdfWithFilename(pdfBlobUrl, downloadFilename);
    } finally {
      setDownloadingPdf(false);
    }
  }

  return (
    <div className="max-w-5xl mx-auto space-y-4 pb-12">
      <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 shadow-2xs space-y-4">
        <div>
          <h2 className="text-base sm:text-lg font-bold text-slate-900">
            Instant Paste-JD Resume Tailor
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Paste any job description below to get a single-page ATS resume right away — without adding a company or job to your board.
          </p>
        </div>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs font-semibold text-slate-700">
              Target Role Title (optional — used for resume alignment &amp; filename)
            </span>
            <input
              type="text"
              value={roleTitle}
              onChange={(e) => setRoleTitle(e.target.value)}
              placeholder="e.g., Full Stack Developer / Frontend Engineer"
              className="w-full rounded-lg bg-slate-50 border border-slate-300 px-3 py-2 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
            />
          </label>

          <label className="block space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">
                Job Description Text
              </span>
              <span className="text-[11px] text-slate-500">
                {jdText.trim().length} / 60+ chars
              </span>
            </div>
            <textarea
              rows={7}
              value={jdText}
              onChange={(e) => setJdText(e.target.value)}
              placeholder="Paste the complete job description here..."
              className="w-full rounded-lg bg-slate-50 border border-slate-300 px-3 py-2.5 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
            />
          </label>
        </div>
      </div>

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

      <ProgressLoader
        active={busy}
        mode="tailor"
        title="Generating Tailored Resume from JD..."
      />

      <KeywordMatchPanel
        title="JD Keyword Alignment & Customization"
        subtitle="Target 75%–80%+ match by selecting skills you know or adding custom emphasis notes before regenerating."
        matchedKeywords={matchedKeywords}
        missingKeywords={missingKeywords}
        keywordMatchPct={keywordMatchPct}
        selectedExtraKeywords={selectedExtraKeywords}
        onToggleExtraKeyword={toggleExtraKeyword}
        onAddCustomKeyword={addCustomKeyword}
        saveAddedToProfile={saveAddedToProfile}
        onChangeSaveAddedToProfile={setSaveAddedToProfile}
        customInstructions={customInstructions}
        onChangeCustomInstructions={setCustomInstructions}
        busy={busy}
        hasPdf={Boolean(pdfBlobUrl)}
        pdfPreviewUrl={pdfBlobUrl}
        downloadFilename={downloadFilename}
        downloadingPdf={downloadingPdf}
        onDownloadPdf={() => void handleDownload()}
        onGenerate={() => void handleGenerate()}
      />

      <div className="rounded-xl border border-slate-200 bg-white p-3 sm:p-4">
        {pdfBlobUrl ? (
          <iframe
            title="Tailored JD Resume Preview"
            src={pdfBlobUrl}
            className="w-full h-[60dvh] sm:h-[680px] rounded-lg border border-slate-200 bg-white"
          />
        ) : (
          <div className="py-12 text-center text-xs text-slate-500 space-y-2">
            <FileText className="h-8 w-8 text-slate-400 mx-auto" />
            <p className="font-medium text-slate-700">Your tailored single-page PDF will preview here.</p>
            <p>No company or listing is saved to your job board when tailoring directly from JD text.</p>
          </div>
        )}
      </div>
    </div>
  );
}
