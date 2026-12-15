import { useState } from "react";
import { ShieldCheck, Sparkles, MailCheck, Lock } from "lucide-react";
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
    <div className="min-h-screen flex flex-col justify-center px-4 py-10 bg-gradient-to-b from-slate-950 via-slate-900 to-slate-950">
      <div className="w-full max-w-md mx-auto bg-slate-900/90 border border-slate-800 rounded-2xl p-6 sm:p-8 shadow-2xl">
        <div className="flex items-center gap-3 mb-6">
          <div className="h-11 w-11 rounded-xl bg-indigo-500/15 border border-indigo-400/30 flex items-center justify-center text-indigo-400">
            <Sparkles className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-white tracking-tight">Job Apply Agent</h1>
            <p className="text-xs text-slate-400">Multi-user AI application & outreach copilot</p>
          </div>
        </div>

        <p className="text-sm text-slate-300 leading-relaxed mb-6">
          Sign in with Google to sync your isolated job queue, tailored ATS resumes, and Gmail Draft
          outreach with strict human-in-the-loop approval gates.
        </p>

        <div className="space-y-3 mb-6">
          <div className="flex items-start gap-3 text-xs text-slate-300 bg-slate-950/60 border border-slate-800/80 rounded-xl p-3">
            <MailCheck className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-100">Gmail Drafts Only by Default:</span>{" "}
              Requests <code className="text-indigo-300">gmail.compose</code> offline access to save
              drafts; nothing is sent without your explicit approval.
            </div>
          </div>
          <div className="flex items-start gap-3 text-xs text-slate-300 bg-slate-950/60 border border-slate-800/80 rounded-xl p-3">
            <ShieldCheck className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-100">Pre-Submit Stop Gate:</span>{" "}
              Playwright pauses before final form submission and on CAPTCHAs/logins.
            </div>
          </div>
          <div className="flex items-start gap-3 text-xs text-slate-300 bg-slate-950/60 border border-slate-800/80 rounded-xl p-3">
            <Lock className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <span className="font-semibold text-slate-100">Per-User Isolation:</span>{" "}
              Row-Level Security and Fernet-encrypted token storage isolate your data.
            </div>
          </div>
        </div>

        {!isSupabaseConfigured && (
          <div className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
            Configure <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code> in{" "}
            <code>web/.env</code> to enable authentication.
          </div>
        )}

        {error && (
          <div className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
            {error}
          </div>
        )}

        <button
          type="button"
          onClick={handleGoogleLogin}
          disabled={loading}
          className="w-full flex items-center justify-center gap-3 rounded-xl bg-white hover:bg-slate-100 active:bg-slate-200 disabled:opacity-60 text-slate-900 font-semibold text-sm py-3 px-4 transition cursor-pointer shadow-lg"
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
      </div>
    </div>
  );
}
