import { useState } from "react";
import { Check, Download, ExternalLink, Loader2, Plus, RefreshCw } from "lucide-react";

interface KeywordMatchPanelProps {
  title: string;
  subtitle: string;
  matchedKeywords: string[];
  missingKeywords: string[];
  keywordMatchPct: number | null;
  selectedExtraKeywords: string[];
  onToggleExtraKeyword: (kw: string) => void;
  onAddCustomKeyword: (kw: string) => void;
  saveAddedToProfile: boolean;
  onChangeSaveAddedToProfile: (val: boolean) => void;
  customInstructions: string;
  onChangeCustomInstructions: (val: string) => void;
  busy: boolean;
  hasPdf: boolean;
  pdfPreviewUrl: string | null;
  downloadFilename: string;
  downloadingPdf?: boolean;
  onDownloadPdf?: () => void;
  onGenerate: () => void;
}

export function KeywordMatchPanel({
  title,
  subtitle,
  matchedKeywords,
  missingKeywords,
  keywordMatchPct,
  selectedExtraKeywords,
  onToggleExtraKeyword,
  onAddCustomKeyword,
  saveAddedToProfile,
  onChangeSaveAddedToProfile,
  customInstructions,
  onChangeCustomInstructions,
  busy,
  hasPdf,
  pdfPreviewUrl,
  downloadFilename,
  downloadingPdf,
  onDownloadPdf,
  onGenerate,
}: KeywordMatchPanelProps) {
  const [customKeywordInput, setCustomKeywordInput] = useState("");

  function submitCustomKeyword() {
    const clean = customKeywordInput.trim();
    if (!clean) return;
    onAddCustomKeyword(clean);
    setCustomKeywordInput("");
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-3.5 sm:p-4 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
        <div>
          <h3 className="text-sm font-bold text-slate-900">{title}</h3>
          <p className="text-xs text-slate-500">{subtitle}</p>
        </div>
        {pdfPreviewUrl && (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {onDownloadPdf && (
              <button
                type="button"
                disabled={downloadingPdf}
                onClick={onDownloadPdf}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
              >
                {downloadingPdf ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>Download {downloadFilename}</span>
              </button>
            )}
            <a
              href={pdfPreviewUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700"
            >
              <ExternalLink className="h-3.5 w-3.5" /> Open
            </a>
          </div>
        )}
      </div>

      {keywordMatchPct !== null && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-700">ATS Keyword Match</span>
            <span
              className={`font-bold ${
                keywordMatchPct >= 75 ? "text-emerald-700" : "text-amber-700"
              }`}
            >
              {keywordMatchPct}% {keywordMatchPct >= 75 ? "(Strong Target Met)" : "(Target: 75%–80%+)"}
            </span>
          </div>
          <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                keywordMatchPct >= 75 ? "bg-emerald-600" : "bg-amber-500"
              }`}
              style={{ width: `${Math.min(100, Math.max(0, keywordMatchPct))}%` }}
            />
          </div>
        </div>
      )}

      {(matchedKeywords.length > 0 || missingKeywords.length > 0 || hasPdf || selectedExtraKeywords.length > 0) && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 pt-1">
          <div className="rounded-lg bg-slate-50 border border-slate-200 p-3">
            <div className="text-[11px] font-semibold text-emerald-700 mb-2">
              In Your Resume ({matchedKeywords.length})
            </div>
            <div className="flex flex-wrap gap-1.5">
              {matchedKeywords.length === 0 ? (
                <span className="text-xs text-slate-400">
                  Generate your resume to see matched keywords.
                </span>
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

          <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-700">
                Missing from Resume vs JD ({missingKeywords.length})
              </span>
              <span className="text-[10px] text-slate-500">Tap to include</span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {missingKeywords.length === 0 && selectedExtraKeywords.length === 0 ? (
                <span className="text-xs text-slate-400">
                  All detected JD keywords are covered.
                </span>
              ) : (
                <>
                  {missingKeywords.map((kw) => {
                    const active = selectedExtraKeywords.includes(kw);
                    return (
                      <button
                        key={kw}
                        type="button"
                        onClick={() => onToggleExtraKeyword(kw)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
                          active
                            ? "bg-blue-600 border-blue-600 text-white"
                            : "bg-white border-slate-300 text-slate-700 hover:border-blue-500"
                        }`}
                      >
                        {active ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                        {kw}
                      </button>
                    );
                  })}
                  {selectedExtraKeywords
                    .filter((k) => !missingKeywords.includes(k))
                    .map((kw) => (
                      <button
                        key={kw}
                        type="button"
                        onClick={() => onToggleExtraKeyword(kw)}
                        className="inline-flex items-center gap-1 rounded-md border bg-blue-600 border-blue-600 text-white px-2 py-0.5 text-[11px] font-medium cursor-pointer"
                      >
                        <Check className="h-3 w-3" />
                        {kw}
                      </button>
                    ))}
                </>
              )}
            </div>

            <div className="flex gap-1.5 pt-1">
              <input
                type="text"
                value={customKeywordInput}
                onChange={(e) => setCustomKeywordInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    submitCustomKeyword();
                  }
                }}
                placeholder="Add another keyword you know..."
                className="flex-1 min-w-0 rounded-md bg-white border border-slate-300 px-2.5 py-1 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
              />
              <button
                type="button"
                onClick={submitCustomKeyword}
                className="rounded-md bg-white border border-slate-300 hover:bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700 cursor-pointer shrink-0"
              >
                Add
              </button>
            </div>

            {selectedExtraKeywords.length > 0 && (
              <label className="flex items-center gap-2 text-[11px] text-slate-600 pt-0.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={saveAddedToProfile}
                  onChange={(e) => onChangeSaveAddedToProfile(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600"
                />
                Also save selected skills to my master Profile
              </label>
            )}
          </div>
        </div>
      )}

      {/* Custom Requirements + Generate CTA */}
      <div className="space-y-2 pt-1 border-t border-slate-100">
        <label className="block space-y-1">
          <span className="text-xs font-semibold text-slate-700">
            Custom Requirements / Tailoring Instructions (optional)
          </span>
          <textarea
            rows={2}
            value={customInstructions}
            onChange={(e) => onChangeCustomInstructions(e.target.value)}
            placeholder="e.g., Emphasize my REST API and PostgreSQL work, weave in CI/CD & unit testing terminology from the JD, target 80%+ match..."
            className="w-full rounded-lg bg-slate-50 border border-slate-300 px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
          />
        </label>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500">
            {selectedExtraKeywords.length > 0
              ? `${selectedExtraKeywords.length} extra keyword(s) queued for inclusion`
              : "Aligns summary, categorized skills & top 3 projects cleanly on 1 page."}
          </span>
          <button
            type="button"
            onClick={onGenerate}
            disabled={busy}
            className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            {busy ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            {busy
              ? "Generating..."
              : hasPdf
                ? "Regenerate Resume"
                : "Generate Tailored PDF"}
          </button>
        </div>
      </div>
    </div>
  );
}
