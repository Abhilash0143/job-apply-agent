import { useCallback, useEffect, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { Briefcase, User, Plus, LogOut, MailCheck, RefreshCw } from "lucide-react";
import { supabase } from "./lib/supabase";
import {
  isBackendApiConfigured,
  syncGoogleRefreshToken,
  triggerDiscoveryViaBackend,
} from "./lib/api";
import { popLatestSharedPayload } from "./lib/shareStore";
import { LoginPage } from "./pages/LoginPage";
import { ProfilePage } from "./pages/ProfilePage";
import { JobQueue } from "./components/JobQueue";
import { JobDetailModal } from "./components/JobDetailModal";
import { QuickTailorDrawer } from "./components/QuickTailorDrawer";
import type { JobRecord, JobStatus, SharedPayload, TailoredResumeRow } from "./types";

type ActiveTab = "queue" | "profile";

const AUTO_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>("queue");
  const [gmailConnected, setGmailConnected] = useState(false);
  const [candidateName, setCandidateName] = useState<string>("");

  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [tailoredByJobId, setTailoredByJobId] = useState<Record<string, TailoredResumeRow>>({});
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [selectedJobMobile, setSelectedJobMobile] = useState<JobRecord | null>(null);

  const [quickTailorOpen, setQuickTailorOpen] = useState(false);
  const [sharedPayload, setSharedPayload] = useState<SharedPayload | null>(null);

  const userId = session?.user?.id ?? null;
  const lastFetchedAtRef = useRef<number>(0);
  const fetchedUserRef = useRef<string | null>(null);
  const tokenSyncedForUserRef = useRef<string | null>(null);

  const handleOAuthTokenCapture = useCallback(async (nextSession: Session | null) => {
    if (!nextSession || !supabase) return;

    const uid = nextSession.user.id;
    const refreshToken = (nextSession as Session & { provider_refresh_token?: string | null })
      .provider_refresh_token;

    if (refreshToken && isBackendApiConfigured() && tokenSyncedForUserRef.current !== uid) {
      try {
        const res = await syncGoogleRefreshToken(nextSession.access_token, {
          provider_refresh_token: refreshToken,
          provider_email: nextSession.user.email,
          scopes: ["https://www.googleapis.com/auth/gmail.compose"],
        });
        if (res.connected) {
          tokenSyncedForUserRef.current = uid;
          setGmailConnected(true);
          return;
        }
      } catch (err) {
        console.warn("Unable to sync Google refresh token to backend:", err);
      }
    }

    if (tokenSyncedForUserRef.current === uid) return;
    tokenSyncedForUserRef.current = uid;

    const { data } = await supabase
      .from("user_integrations")
      .select("gmail_connected")
      .eq("user_id", uid)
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

    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // Avoid recreating state / re-fetching listings when Supabase silently refreshes tokens on tab focus
      if (event === "TOKEN_REFRESHED") {
        setSession((prev) =>
          prev?.access_token === nextSession?.access_token ? prev : nextSession
        );
        return;
      }
      setSession(nextSession);
      if (nextSession && event === "SIGNED_IN") {
        void handleOAuthTokenCapture(nextSession);
      }
    });

    return () => {
      listener.subscription.unsubscribe();
    };
  }, [handleOAuthTokenCapture]);

  const fetchJobs = useCallback(
    async (force = false) => {
      if (!supabase || !userId) return;
      const now = Date.now();
      if (
        !force &&
        fetchedUserRef.current === userId &&
        now - lastFetchedAtRef.current < AUTO_REFRESH_INTERVAL_MS
      ) {
        return;
      }

      setLoadingJobs(true);
      try {
        const [{ data: jobsData, error: jobsErr }, { data: trData }, { data: profData }] =
          await Promise.all([
            supabase
              .from("jobs")
              .select("*")
              .eq("user_id", userId)
              .order("posted_at", { ascending: false, nullsFirst: false })
              .limit(250),
            supabase
              .from("tailored_resumes")
              .select("*")
              .eq("user_id", userId),
            supabase
              .from("candidate_profiles")
              .select("full_name,profile_json")
              .eq("user_id", userId)
              .maybeSingle(),
          ]);

        if (!jobsErr && jobsData) {
          setJobs(jobsData as JobRecord[]);
          lastFetchedAtRef.current = Date.now();
          fetchedUserRef.current = userId;
        }
        if (trData) {
          const nextMap: Record<string, TailoredResumeRow> = {};
          for (const row of trData as TailoredResumeRow[]) {
            nextMap[row.job_id] = row;
          }
          setTailoredByJobId(nextMap);
        }
        const resolvedName =
          (profData as { full_name?: string | null; profile_json?: { full_name?: string | null } } | null)
            ?.full_name ||
          (profData as { profile_json?: { full_name?: string | null } } | null)?.profile_json
            ?.full_name ||
          "";
        if (resolvedName) {
          setCandidateName(resolvedName);
        }
      } finally {
        setLoadingJobs(false);
      }
    },
    [userId]
  );

  useEffect(() => {
    if (!userId) {
      fetchedUserRef.current = null;
      lastFetchedAtRef.current = 0;
      return;
    }
    void fetchJobs(false);

    // Periodic 15-minute background refresh only when elapsed
    const timer = window.setInterval(() => {
      void fetchJobs(false);
    }, AUTO_REFRESH_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
    };
  }, [userId, fetchJobs]);

  useEffect(() => {
    if (!userId) return;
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
  }, [userId]);

  async function handleBulkUpdateStatus(jobIds: string[], status: JobStatus) {
    if (!supabase || !userId || jobIds.length === 0) return;
    const { error } = await supabase
      .from("jobs")
      .update({ status })
      .eq("user_id", userId)
      .in("id", jobIds);

    if (!error) {
      setJobs((prev) =>
        prev.map((j) => (jobIds.includes(j.id) ? { ...j, status } : j))
      );
    }
  }

  function handleJobUpdated(updated: JobRecord) {
    setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    setSelectedJobMobile((prev) => (prev?.id === updated.id ? updated : prev));
  }

  function handleTailoredUpdated(jobId: string, row: TailoredResumeRow) {
    setTailoredByJobId((prev) => ({ ...prev, [jobId]: row }));
  }

  async function handleDiscoverLatest() {
    if (!session) return;
    if (!isBackendApiConfigured()) {
      setBannerMessage("Set VITE_API_BASE_URL to trigger live job crawling from the UI.");
      return;
    }
    setDiscovering(true);
    setBannerMessage(null);
    try {
      const res = await triggerDiscoveryViaBackend(session.access_token, { max_evaluations: 20 });
      await fetchJobs(true);
      setBannerMessage(
        `Crawl complete: ${res.persisted_count} new matching role(s) added to your board.`
      );
    } catch (err) {
      setBannerMessage(err instanceof Error ? err.message : "Failed to crawl latest jobs.");
    } finally {
      setDiscovering(false);
    }
  }

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 text-slate-500 text-sm">
        Loading workspace...
      </div>
    );
  }

  if (!session) {
    return <LoginPage />;
  }

  const effectiveCandidateName =
    candidateName ||
    String(session.user.user_metadata?.full_name || "") ||
    session.user.email?.split("@")[0] ||
    "Candidate";

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="max-w-7xl mx-auto px-3 sm:px-4 h-14 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/as-icon-transparent-512.png"
              alt="AS Job Portal"
              className="h-8 w-8 sm:h-9 sm:w-9 rounded-lg object-contain shrink-0"
            />
            <span className="font-bold text-sm sm:text-base text-slate-900 truncate">
              AS Job Portal
            </span>
            {gmailConnected && (
              <span className="hidden md:inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                <MailCheck className="h-3 w-3" /> Gmail Linked
              </span>
            )}
          </div>

          <nav className="flex items-center gap-1.5 sm:gap-2">
            {/* Desktop Tab Switcher */}
            <div className="hidden sm:flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTab("queue")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  activeTab === "queue"
                    ? "bg-blue-50 text-blue-700 border border-blue-200"
                    : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                <Briefcase className="h-3.5 w-3.5" />
                <span>Jobs</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("profile")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  activeTab === "profile"
                    ? "bg-blue-50 text-blue-700 border border-blue-200"
                    : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                <User className="h-3.5 w-3.5" />
                <span>Profile &amp; Resume</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                setSharedPayload(null);
                setQuickTailorOpen(true);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-blue-600 hover:bg-blue-700 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white cursor-pointer shadow-2xs"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add Job</span>
            </button>

            {activeTab === "queue" && (
              <button
                type="button"
                aria-label="Refresh job list"
                onClick={() => void fetchJobs(true)}
                className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                title="Refresh job listings"
              >
                <RefreshCw className={`h-4 w-4 ${loadingJobs ? "animate-spin" : ""}`} />
              </button>
            )}

            <button
              type="button"
              aria-label="Sign out"
              onClick={() => void supabase?.auth.signOut()}
              className="rounded-lg p-1.5 text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
              title="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </nav>
        </div>

        {/* Mobile Tab Switcher Strip */}
        <div className="sm:hidden border-t border-slate-100 px-3 py-1.5 grid grid-cols-2 gap-2 bg-slate-50/70">
          <button
            type="button"
            onClick={() => setActiveTab("queue")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition cursor-pointer ${
              activeTab === "queue"
                ? "bg-white text-blue-700 border border-blue-200 shadow-2xs"
                : "text-slate-600"
            }`}
          >
            <Briefcase className="h-3.5 w-3.5" />
            <span>Jobs Board</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("profile")}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-semibold transition cursor-pointer ${
              activeTab === "profile"
                ? "bg-white text-blue-700 border border-blue-200 shadow-2xs"
                : "text-slate-600"
            }`}
          >
            <User className="h-3.5 w-3.5" />
            <span>Profile &amp; Resume</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-3 sm:px-4 py-4 sm:py-5 space-y-4">
        {bannerMessage && (
          <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2.5 text-xs font-medium text-blue-900 flex items-center justify-between gap-2">
            <span>{bannerMessage}</span>
            <button
              type="button"
              onClick={() => setBannerMessage(null)}
              className="text-blue-600 hover:text-blue-800 font-semibold cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {activeTab === "queue" ? (
          <JobQueue
            jobs={jobs}
            tailoredByJobId={tailoredByJobId}
            loading={loadingJobs}
            discovering={discovering}
            userId={session.user.id}
            accessToken={session.access_token}
            candidateName={effectiveCandidateName}
            onSelectJobMobile={(job) => setSelectedJobMobile(job)}
            onBulkUpdateStatus={handleBulkUpdateStatus}
            onJobUpdated={handleJobUpdated}
            onTailoredUpdated={handleTailoredUpdated}
            onDiscoverLatest={handleDiscoverLatest}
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
        job={selectedJobMobile}
        userId={session.user.id}
        accessToken={session.access_token}
        candidateName={effectiveCandidateName}
        initialTailored={selectedJobMobile ? tailoredByJobId[selectedJobMobile.id] : null}
        onClose={() => setSelectedJobMobile(null)}
        onJobUpdated={handleJobUpdated}
        onTailoredUpdated={handleTailoredUpdated}
      />

      <QuickTailorDrawer
        open={quickTailorOpen}
        accessToken={session.access_token}
        initialSharePayload={sharedPayload}
        onClose={() => setQuickTailorOpen(false)}
        onIngested={() => void fetchJobs(true)}
      />
    </div>
  );
}
