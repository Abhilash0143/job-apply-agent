import { useEffect, useState } from "react";
import { X, Link2, FileText, Image as ImageIcon, Loader2, AlertTriangle, CheckCircle2 } from "lucide-react";
import {
  ingestTier1Url,
  ingestTier2Text,
  ingestTier3Screenshots,
  isBackendApiConfigured,
} from "../lib/api";
import type { SharedPayload } from "../types";

interface QuickTailorDrawerProps {
  open: boolean;
  accessToken: string;
  initialSharePayload: SharedPayload | null;
  onClose: () => void;
  onIngested: () => void;
}

type TierTab = "tier1_url" | "tier2_text" | "tier3_vision";

function extractUrlFromText(text: string): string {
  const match = text.match(/https?:\/\/[^\s]+/i);
  return match ? match[0] : "";
}

export function QuickTailorDrawer({
  open,
  accessToken,
  initialSharePayload,
  onClose,
  onIngested,
}: QuickTailorDrawerProps) {
  const [activeTier, setActiveTier] = useState<TierTab>("tier1_url");
  const [urlInput, setUrlInput] = useState("");
  const [savedUrl, setSavedUrl] = useState<string | null>(null);
  const [rawText, setRawText] = useState("");
  const [screenshots, setScreenshots] = useState<File[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  useEffect(() => {
    if (!initialSharePayload) return;
    const sharedUrl =
      initialSharePayload.url.trim() || extractUrlFromText(initialSharePayload.text || "");
    if (sharedUrl) {
      setUrlInput(sharedUrl);
      setSavedUrl(sharedUrl);
    }
    if (initialSharePayload.text && !initialSharePayload.text.startsWith("http")) {
      setRawText(
        [initialSharePayload.title, initialSharePayload.text].filter(Boolean).join("\n\n")
      );
    }
    if (initialSharePayload.screenshots.length > 0) {
      const files = initialSharePayload.screenshots.slice(0, 3).map(
        (s) => new File([s.buffer], s.name, { type: s.type || "image/png" })
      );
      setScreenshots(files);
      setActiveTier("tier3_vision");
    } else if (sharedUrl) {
      setActiveTier("tier1_url");
    } else if (initialSharePayload.text.trim().length >= 100) {
      setActiveTier("tier2_text");
    }
  }, [initialSharePayload]);

  if (!open) return null;

  async function handleSubmit() {
    setSubmitting(true);
    setStatusMessage(null);
    setFallbackNotice(null);

    try {
      if (!isBackendApiConfigured()) {
        throw new Error(
          "VITE_API_BASE_URL is not configured. Start the Python API or run `python main.py --stage ingest`."
        );
      }

      if (activeTier === "tier1_url") {
        const res = await ingestTier1Url(accessToken, urlInput.trim());
        if (res.status === "FALLBACK_REQUIRED") {
          setSavedUrl(res.saved_url || urlInput.trim());
          setFallbackNotice(
            res.reason ||
              "URL was blocked or login-gated. Your URL is preserved — paste the job description or upload 1–3 screenshots."
          );
          setActiveTier("tier2_text");
          return;
        }
        setStatusMessage({
          type: "ok",
          text: `Added ${res.parsed_job?.title || "job"} at ${res.parsed_job?.company || "company"} to your board.`,
        });
        onIngested();
        return;
      }

      if (activeTier === "tier2_text") {
        if (rawText.trim().length < 100) {
          throw new Error("Paste at least 100 characters of the job description.");
        }
        const res = await ingestTier2Text(accessToken, rawText.trim(), savedUrl || urlInput.trim() || null);
        setStatusMessage({
          type: "ok",
          text: `Added ${res.parsed_job?.title || "job"} from pasted job description.`,
        });
        onIngested();
        return;
      }

      if (screenshots.length === 0 || screenshots.length > 3) {
        throw new Error("Select between 1 and 3 screenshots (PNG, JPEG, or WebP).");
      }
      const res = await ingestTier3Screenshots(
        accessToken,
        screenshots,
        savedUrl || urlInput.trim() || null
      );
      setStatusMessage({
        type: "ok",
        text: `Added ${res.parsed_job?.title || "job"} from ${screenshots.length} screenshot(s).`,
      });
      onIngested();
    } catch (err) {
      setStatusMessage({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to import job.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-xs">
      <div className="w-full max-w-lg bg-white border-l border-slate-200 h-full flex flex-col shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div>
            <h3 className="text-sm font-bold text-slate-900">Import External Job</h3>
            <p className="text-xs text-slate-500">
              Import via job URL, pasted description, or 1–3 screenshots to tailor your resume
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="px-5 pt-4 grid grid-cols-3 gap-2">
          {(
            [
              ["tier1_url", "1. Job URL", Link2],
              ["tier2_text", "2. Paste JD", FileText],
              ["tier3_vision", "3. Screenshots", ImageIcon],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTier(id)}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 px-2 text-xs font-semibold border transition cursor-pointer ${
                activeTier === id
                  ? "bg-blue-50 border-blue-600 text-blue-700"
                  : "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {fallbackNotice && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-600" />
              <div>
                <div className="font-semibold">URL Fetch Blocked</div>
                <p className="mt-0.5 text-amber-800">{fallbackNotice}</p>
              </div>
            </div>
          )}

          {savedUrl && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 truncate">
              <span className="text-slate-400 font-medium">Job Link:</span> {savedUrl}
            </div>
          )}

          {activeTier === "tier1_url" && (
            <label className="block space-y-1.5">
              <span className="text-xs font-semibold text-slate-700">Job Posting URL</span>
              <input
                type="url"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setSavedUrl(e.target.value || null);
                }}
                placeholder="https://boards.greenhouse.io/..."
                className="w-full rounded-lg bg-white border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
              />
              <p className="text-[11px] text-slate-500">
                If a board blocks automated requests, your link is saved and you can paste the JD text next.
              </p>
            </label>
          )}

          {activeTier === "tier2_text" && (
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700">Pasted Job Description</span>
                <span className="text-[11px] text-slate-500">{rawText.trim().length} / 100+ chars</span>
              </div>
              <textarea
                rows={10}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="Paste the full job description text here (minimum 100 characters)..."
                className="w-full rounded-lg bg-white border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
              />
            </label>
          )}

          {activeTier === "tier3_vision" && (
            <div className="space-y-3">
              <label className="block rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 p-6 text-center cursor-pointer hover:border-blue-500 transition">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const picked = Array.from(e.target.files || []).slice(0, 3);
                    setScreenshots(picked);
                  }}
                />
                <ImageIcon className="h-7 w-7 text-blue-600 mx-auto mb-2" />
                <div className="text-xs font-semibold text-slate-900">
                  Upload 1–3 job screenshots (PNG, JPEG, WebP)
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Useful for mobile app job listings or gated career portals
                </div>
              </label>

              {screenshots.length > 0 && (
                <ul className="space-y-2">
                  {screenshots.map((file, idx) => (
                    <li
                      key={`${file.name}-${idx}`}
                      className="flex items-center justify-between rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-700"
                    >
                      <span className="truncate">{file.name}</span>
                      <span className="text-slate-500 shrink-0">
                        {Math.round(file.size / 1024)} KB
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {statusMessage && (
            <div
              className={`rounded-xl border px-3.5 py-2.5 text-xs flex items-center gap-2 ${
                statusMessage.type === "ok"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-rose-200 bg-rose-50 text-rose-700"
              }`}
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{statusMessage.text}</span>
            </div>
          )}
        </div>

        <div className="p-4 border-t border-slate-200 bg-slate-50 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-white border border-slate-300 hover:bg-slate-50 px-4 py-2 text-xs font-semibold text-slate-700 cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {submitting ? "Importing..." : "Add Job to Board"}
          </button>
        </div>
      </div>
    </div>
  );
}
