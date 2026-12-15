import { useCallback, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { Briefcase, User, Plus, LogOut, MailCheck, RefreshCw } from "lucide-react";
import { supabase } from "./lib/supabase";
import { isBackendApiConfigured, launchLocalApply, syncGoogleRefreshToken } from "./lib/api";
import { popLatestSharedPayload } from "./lib/shareStore";
import { LoginPage } from "./pages/LoginPage";
import { ProfilePage } from "./pages/ProfilePage";
import { JobQueue } from "./components/JobQueue";
import { JobDetailModal } from "./components/JobDetailModal";
import { QuickTailorDrawer } from "./components/QuickTailorDrawer";
import type { JobRecord, JobStatus, SharedPayload } from "./types";

type ActiveTab = "queue" | "profile";

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>("queue");
  const [gmailConnected, setGmailConnected] = useState(false);

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [selectedJob, setSelectedJob] = useState<JobRecord | null>(null);

  const [quickTailorOpen, setQuickTailorOpen] = useState(false);
  const [sharedPayload, setSharedPayload] = useState<SharedPayload | null>(null);

  const handleOAuthTokenCapture = useCallback(async (nextSession: Session | null) => {
    if (!nextSession || !supabase) return;

    const refreshToken = (nextSession as Session & { provider_refresh_token?: string | null })
      .provider_refresh_token;

    if (refreshToken && isBackendApiConfigured()) {
      try {
        const res = await syncGoogleRefreshToken(nextSession.access_token, {
          provider_refresh_token: refreshToken,
          provider_email: nextSession.user.email,
          scopes: ["https://www.googleapis.com/auth/gmail.compose"],
        });
        if (res.connected) {
          setGmailConnected(true);
          return;
        }
      } catch (err) {
        console.warn("Unable to sync Google refresh token to backend:", err);
      }
    }

    const { data } = await supabase
      .from("user_integrations")
      .select("gmail_connected")
      .eq("user_id", nextSession.user.id)
      .eq("provider", "google")
      .maybeSingle();

    if (data?.gmail_connected) {
      setGmailConnected(true);
    }
  }, []);

  useEffect(() => {
    if (!supabase) {
      setAuthReady(true);
      return;
    }

    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthReady(true);
      void handleOAuthTokenCapture(data.session);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      void handleOAuthTokenCapture(nextSession);
    });

    return () => {
      listener.subscription.unsubscribe();
    };
  }, [handleOAuthTokenCapture]);

  const fetchJobs = useCallback(async () => {
    if (!supabase || !session) return;
    setLoadingJobs(true);
    const { data, error } = await supabase
      .from("jobs")
      .select("*")
      .eq("user_id", session.user.id)
      .order("posted_at", { ascending: false, nullsFirst: false })
      .limit(200);

    if (!error && data) {
      setJobs(data as JobRecord[]);
    }
    setLoadingJobs(false);
  }, [session]);

  useEffect(() => {
    if (session) {
      void fetchJobs();
    }
  }, [session, fetchJobs]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    async function checkShareTargetPayload() {
      const payload = await popLatestSharedPayload().catch(() => null);
      if (!active) return;
      if (payload) {
        setSharedPayload(payload);
        setQuickTailorOpen(true);
        const url = new URL(window.location.href);
        if (url.searchParams.has("share_pending")) {
          url.searchParams.delete("share_pending");
          window.history.replaceState({}, "", url.toString());
        }
      }
    }
    void checkShareTargetPayload();
    return () => {
      active = false;
    };
  }, [session]);

  async function handleBulkUpdateStatus(jobIds: string[], status: JobStatus) {
    if (!supabase || !session || jobIds.length === 0) return;
    const { error } = await supabase
      .from("jobs")
      .update({ status })
      .eq("user_id", session.user.id)
      .in("id", jobIds);

    if (!error) {
      setJobs((prev) =>
        prev.map((j) => (jobIds.includes(j.id) ? { ...j, status } : j))
      );
    }
  }

  function handleJobUpdated(updated: JobRecord) {
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    setSelectedJob(updated);
  }

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-400 text-sm">
        Initializing session...
      </div>
    );
  }

  if (!session) {
    return <LoginPage />;
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg bg-indigo-600/20 border border-indigo-500/40 flex items-center justify-center text-indigo-400 shrink-0">
              <Briefcase className="h-4 w-4" />
            </div>
            <span className="font-bold text-sm sm:text-base text-white truncate">
              Job Apply Agent
            </span>
            {gmailConnected && (
              <span className="hidden sm:inline-flex items-center gap-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 px-2 py-0.5 text-[11px] text-emerald-300">
                <MailCheck className="h-3 w-3" /> Gmail Linked
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab("queue")}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                activeTab === "queue"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-300 hover:bg-slate-800"
              }`}
            >
              <Briefcase className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Queue</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("profile")}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                activeTab === "profile"
                  ? "bg-indigo-600 text-white"
                  : "text-slate-300 hover:bg-slate-800"
              }`}
            >
              <User className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Profile</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setSharedPayload(null);
                setQuickTailorOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Quick Tailor</span>
            </button>

            {activeTab === "queue" && (
              <button
                type="button"
                aria-label="Refresh jobs"
                onClick={() => void fetchJobs()}
                className="rounded-xl p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <RefreshCw className="h-4 w-4" />
              </button>
            )}

            <button
              type="button"
              aria-label="Sign out"
              onClick={() => void supabase?.auth.signOut()}
              className="rounded-xl p-1.5 text-slate-400 hover:text-rose-300 hover:bg-slate-800 cursor-pointer"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-5">
        {activeTab === "queue" ? (
          <JobQueue
            jobs={jobs}
            loading={loadingJobs}
            accessToken={session.access_token}
            onSelectJob={(job) => setSelectedJob(job)}
            onBulkUpdateStatus={handleBulkUpdateStatus}
            onApplyWithAgent={(job) => launchLocalApply(session.access_token, job.id)}
          />
        ) : (
          <ProfilePage
            userId={session.user.id}
            accessToken={session.access_token}
            userEmail={session.user.email}
          />
        )}
      </main>

      <JobDetailModal
        job={selectedJob}
        userId={session.user.id}
        accessToken={session.access_token}
        onClose={() => setSelectedJob(null)}
        onJobUpdated={handleJobUpdated}
      />

      <QuickTailorDrawer
        open={quickTailorOpen}
        accessToken={session.access_token}
        initialSharePayload={sharedPayload}
        onClose={() => setQuickTailorOpen(false)}
        onIngested={() => void fetchJobs()}
      />
    </div>
  );
}
export default App;
