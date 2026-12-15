import { useState } from "react";
import { FileCheck2, Globe2, MailCheck, Lock } from "lucide-react";
import { isSupabaseConfigured, supabase } from "../lib/supabase";

export function LoginPage() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleGoogleLogin() {
    if (!supabase) {
      setError("Supabase environment variables (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) are missing.");
      return;
    }
    setLoading(true);
    setError(null);

    try {
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          scopes: "https://www.googleapis.com/auth/gmail.compose",
          redirectTo: window.location.origin,
          queryParams: {
            access_type: "offline",
            prompt: "consent",
          },
        },
      });
      if (oauthError) {
        setError(oauthError.message);
        setLoading(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to initiate Google sign-in.");
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen flex flex-col justify-center px-4 py-12 bg-slate-50">
      <div className="w-full max-w-md mx-auto bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-sm">
        <div className="flex items-center gap-3 mb-6">
          <img
            src="/as-icon-transparent-512.png"
            alt="AS Job Portal"
            className="h-12 w-12 rounded-xl object-contain shrink-0"
          />
          <div>
            <h1 className="text-xl font-bold text-slate-900 tracking-tight">AS Job Portal</h1>
            <p className="text-xs text-slate-500">Global &amp; India Job Search + Resume Studio</p>
          </div>
        </div>

        <p className="text-sm text-slate-600 leading-relaxed mb-6">
          Sign in with Google to browse fresh roles matching your experience level, generate
          keyword-matched single-page PDF resumes, and manage outreach drafts.
        </p>

        <div className="space-y-2.5 mb-6">
          <div className="flex items-start gap-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <Globe2 className="h-4 w-4 text-blue-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-900">Worldwide &amp; India Crawling:</span>{" "}
              Direct company career boards, remote feeds, and fresh openings filtered to your role and
              experience.
            </div>
          </div>
          <div className="flex items-start gap-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <FileCheck2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-900">ATS Keyword-Matched Resumes:</span>{" "}
              Tailors your verified resume to each job description cleanly on a single page with a
              keyword coverage report.
            </div>
          </div>
          <div className="flex items-start gap-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <MailCheck className="h-4 w-4 text-slate-700 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-900">Gmail Drafts on Approval:</span>{" "}
              Requests <code className="text-blue-700 font-mono">gmail.compose</code> to save recruiter
              drafts; nothing is sent without your click.
            </div>
          </div>
          <div className="flex items-start gap-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-xl p-3">
            <Lock className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-900">Private Workspace:</span>{" "}
              Row-level database isolation and encrypted credential storage per account.
            </div>
          </div>
        </div>

        {!isSupabaseConfigured && (
          <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
            Configure <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code> in{" "}
            <code>web/.env</code> to enable authentication.
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
            {error}
          </div>
        )}

        <button
          type="button"
          onClick={handleGoogleLogin}
          disabled={loading}
          className="w-full flex items-center justify-center gap-3 rounded-xl bg-white hover:bg-slate-50 active:bg-slate-100 border border-slate-300 disabled:opacity-60 text-slate-800 font-semibold text-sm py-3 px-4 transition cursor-pointer shadow-xs"
        >
          <svg className="h-5 w-5" viewBox="0 0 24 24" aria-hidden="true">
            <path
              fill="#4285F4"
              d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
            />
            <path
              fill="#34A853"
              d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
            />
            <path
              fill="#FBBC05"
              d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
            />
            <path
              fill="#EA4335"
              d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
            />
          </svg>
          {loading ? "Redirecting to Google..." : "Continue with Google"}
        </button>

        <p className="mt-4 text-center text-[11px] text-slate-400">
          OAuth scope limited to Gmail draft composition &amp; basic profile.
        </p>
      </div>
    </div>
  );
}
