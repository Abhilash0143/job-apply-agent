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
              "URL was blocked or login-gated. Your URL is preserved—paste the JD text or upload 1-3 screenshots."
          );
          setActiveTier("tier2_text");
          return;
        }
        setStatusMessage({
          type: "ok",
          text: `Ingested ${res.parsed_job?.title || "job"} at ${res.parsed_job?.company || "company"}.`,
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
          text: `Ingested ${res.parsed_job?.title || "job"} from pasted JD text.`,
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
        text: `Ingested ${res.parsed_job?.title || "job"} from ${screenshots.length} screenshot(s).`,
      });
      onIngested();
    } catch (err) {
      setStatusMessage({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to ingest job.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/75 backdrop-blur-xs">
      <div className="w-full max-w-lg bg-slate-950 border-l border-slate-800 h-full flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-bold text-white">Quick Tailor &amp; Mobile Ingestion</h3>
            <p className="text-xs text-slate-400">
              3-tier cascade: URL scrape &rarr; Pasted JD &rarr; 1–3 Screenshots
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Tier Selector */}
        <div className="px-5 pt-4 grid grid-cols-3 gap-2">
          {(
            [
              ["tier1_url", "1. URL", Link2],
              ["tier2_text", "2. JD Text", FileText],
              ["tier3_vision", "3. Screenshots", ImageIcon],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTier(id)}
              className={`flex items-center justify-center gap-1.5 rounded-xl py-2 px-2 text-xs font-semibold border transition cursor-pointer ${
                activeTier === id
                  ? "bg-indigo-600/20 border-indigo-500 text-indigo-200"
                  : "bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {fallbackNotice && (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">FALLBACK_REQUIRED</div>
                <p className="mt-0.5">{fallbackNotice}</p>
              </div>
            </div>
          )}

          {savedUrl && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-xs text-slate-300 truncate">
              <span className="text-slate-500">Preserved URL:</span> {savedUrl}
            </div>
          )}

          {activeTier === "tier1_url" && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-300">Job Posting URL</span>
              <input
                type="url"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setSavedUrl(e.target.value || null);
                }}
                placeholder="https://boards.greenhouse.io/..."
                className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500"
              />
              <p className="text-[11px] text-slate-500">
                If blocked (401/403/429), login-gated, or &lt;250 chars, we keep your URL and switch to Tier 2/3.
              </p>
            </label>
          )}

          {activeTier === "tier2_text" && (
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-300">Pasted Job Description</span>
                <span className="text-[11px] text-slate-400">{rawText.trim().length} / 100+ chars</span>
              </div>
              <textarea
                rows={10}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder="Paste the full job description text here (minimum 100 characters)..."
                className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3.5 py-2.5 text-sm text-white focus:outline-none focus:border-indigo-500"
              />
            </label>
          )}

          {activeTier === "tier3_vision" && (
            <div className="space-y-3">
              <label className="block rounded-2xl border-2 border-dashed border-slate-700 bg-slate-900/50 p-5 text-center cursor-pointer hover:border-indigo-500/60">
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
                <ImageIcon className="h-7 w-7 text-indigo-400 mx-auto mb-2" />
                <div className="text-xs font-semibold text-white">
                  Upload 1–3 job screenshots (PNG, JPEG, WebP)
                </div>
                <div className="text-[11px] text-slate-400 mt-1">
                  Supports Android Share Sheet multipart payloads via Service Worker
                </div>
              </label>

              {screenshots.length > 0 && (
                <ul className="space-y-2">
                  {screenshots.map((file, idx) => (
                    <li
                      key={`${file.name}-${idx}`}
                      className="flex items-center justify-between rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-xs text-slate-200"
                    >
                      <span className="truncate">{file.name}</span>
                      <span className="text-slate-400 shrink-0">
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
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                  : "border-rose-500/40 bg-rose-500/10 text-rose-200"
              }`}
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{statusMessage.text}</span>
            </div>
          )}
        </div>

        <div className="p-4 border-t border-slate-800 bg-slate-900/60 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-slate-800 hover:bg-slate-700 px-4 py-2 text-xs font-semibold text-slate-200 cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {submitting ? "Processing..." : "Extract & Add to Queue"}
          </button>
        </div>
      </div>
    </div>
  );
}
