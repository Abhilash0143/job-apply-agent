import { useEffect, useState, type DragEvent } from "react";
import { UploadCloud, Save, CheckCircle2, FileText, Plus, Trash2, Loader2 } from "lucide-react";
import { supabase } from "../lib/supabase";
import { isBackendApiConfigured, parseResumeViaBackend } from "../lib/api";
import type { CandidateProfileJson, CandidateProfileRow } from "../types";

interface ProfilePageProps {
  userId: string;
  accessToken: string;
  userEmail?: string | null;
}

const EMPTY_PROFILE: CandidateProfileJson = {
  full_name: "",
  email: "",
  phone: "",
  location: "",
  headline: "",
  summary: "",
  years_of_experience: null,
  skills: [],
  target_roles: [],
  preferred_locations: [],
  work_authorization: "Authorized to work in India",
  notice_period: "",
  linkedin_url: "",
  github_url: "",
  portfolio_url: "",
  experience: [],
  education: [],
  projects: [],
  certifications: [],
  languages: [],
  screening_preferences: {
    requires_sponsorship: "No (for India) / Open to Visa Relocation",
    willing_to_relocate: "Yes",
    remote_preference: "India Onsite/Hybrid or Global Remote",
    expected_ctc: "",
    current_ctc: "",
  },
};

function parseCsvList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function ProfilePage({ userId, accessToken, userEmail }: ProfilePageProps) {
  const [profile, setProfile] = useState<CandidateProfileJson>({
    ...EMPTY_PROFILE,
    email: userEmail || "",
  });
  const [resumeFilename, setResumeFilename] = useState<string | null>(null);
  const [resumeStoragePath, setResumeStoragePath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [banner, setBanner] = useState<{ type: "ok" | "err" | "warn"; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      if (!supabase) {
        setLoading(false);
        return;
      }
      const { data, error } = await supabase
        .from("candidate_profiles")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();

      if (!active) return;
      if (error) {
        setBanner({ type: "err", text: error.message });
      } else if (data) {
        const row = data as CandidateProfileRow;
        const pj = row.profile_json || {};
        setProfile({
          ...EMPTY_PROFILE,
          ...pj,
          full_name: pj.full_name ?? row.full_name ?? "",
          email: pj.email ?? row.email ?? userEmail ?? "",
          screening_preferences: {
            ...EMPTY_PROFILE.screening_preferences,
            ...(pj.screening_preferences || {}),
          },
        });
        setResumeFilename(row.resume_filename);
        setResumeStoragePath(row.resume_storage_path);
      }
      setLoading(false);
    }
    void load();
    return () => {
      active = false;
    };
  }, [userId, userEmail]);

  async function handleResumeFile(file: File) {
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".pdf") && !lower.endsWith(".docx")) {
      setBanner({ type: "err", text: "Only .pdf or .docx resume files are supported." });
      return;
    }

    setUploading(true);
    setBanner(null);

    try {
      let nextStoragePath = resumeStoragePath;

      if (supabase) {
        const path = `${userId}/source/${file.name}`;
        const { error: uploadErr } = await supabase.storage.from("resumes").upload(path, file, {
          upsert: true,
          contentType:
            lower.endsWith(".pdf")
              ? "application/pdf"
              : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
        if (!uploadErr) {
          nextStoragePath = path;
          setResumeStoragePath(path);
          setResumeFilename(file.name);
        }
      }

      if (isBackendApiConfigured()) {
        const parsed = await parseResumeViaBackend(accessToken, file);
        setProfile((prev) => ({
          ...prev,
          ...parsed.profile,
          screening_preferences: prev.screening_preferences,
        }));
        if (parsed.resume_storage_path) {
          setResumeStoragePath(parsed.resume_storage_path);
        }
        setResumeFilename(file.name);
        setBanner({
          type: "ok",
          text: `Parsed ${file.name} via Gemini without fabricating missing fields. Review & save below.`,
        });
      } else {
        await supabase?.from("candidate_profiles").upsert(
          {
            user_id: userId,
            resume_filename: file.name,
            resume_storage_path: nextStoragePath,
          },
          { onConflict: "user_id" }
        );
        setBanner({
          type: "warn",
          text: `Uploaded ${file.name} to Storage. Set VITE_API_BASE_URL to enable live Gemini auto-fill, or edit fields manually below.`,
        });
      }
    } catch (err) {
      setBanner({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to upload/parse resume.",
      });
    } finally {
      setUploading(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLLabelElement>) {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) void handleResumeFile(file);
  }

  async function handleSave() {
    if (!supabase) return;
    setSaving(true);
    setBanner(null);
    try {
      const { error } = await supabase.from("candidate_profiles").upsert(
        {
          user_id: userId,
          full_name: profile.full_name || null,
          email: profile.email || null,
          resume_filename: resumeFilename,
          resume_storage_path: resumeStoragePath,
          profile_json: profile,
          parsed_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );
      if (error) throw error;
      setBanner({ type: "ok", text: "Candidate profile and screening preferences saved." });
    } catch (err) {
      setBanner({
        type: "err",
        text: err instanceof Error ? err.message : "Failed to save profile.",
      });
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-slate-400 text-sm gap-2">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading profile...
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto pb-16">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">Candidate Profile & Screening Defaults</h2>
          <p className="text-xs text-slate-400">
            Upload a PDF or DOCX resume to auto-extract verified facts, then edit screening answers.
          </p>
        </div>
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 px-4 py-2.5 text-sm font-semibold text-white transition cursor-pointer"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {saving ? "Saving..." : "Save Profile"}
        </button>
      </div>

      {banner && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs flex items-center gap-2 ${
            banner.type === "ok"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
              : banner.type === "warn"
                ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                : "border-rose-500/40 bg-rose-500/10 text-rose-200"
          }`}
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{banner.text}</span>
        </div>
      )}

      {/* Drag-and-drop Resume Upload */}
      <label
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleDrop}
        className={`block rounded-2xl border-2 border-dashed p-6 text-center transition cursor-pointer ${
          dragActive
            ? "border-indigo-400 bg-indigo-500/10"
            : "border-slate-700 bg-slate-900/60 hover:border-slate-500"
        }`}
      >
        <input
          type="file"
          accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleResumeFile(f);
          }}
        />
        <div className="flex flex-col items-center gap-2">
          {uploading ? (
            <Loader2 className="h-8 w-8 text-indigo-400 animate-spin" />
          ) : (
            <UploadCloud className="h-8 w-8 text-indigo-400" />
          )}
          <div className="text-sm font-semibold text-white">
            {uploading ? "Uploading & parsing resume..." : "Drop your PDF or DOCX resume here"}
          </div>
          <p className="text-xs text-slate-400">
            Stored under <code>resumes/{userId}/source/</code>. Missing fields stay blank (zero fabrication).
          </p>
          {resumeFilename && (
            <div className="mt-1 inline-flex items-center gap-1.5 rounded-full bg-slate-800 px-3 py-1 text-xs text-slate-200">
              <FileText className="h-3.5 w-3.5 text-emerald-400" />
              {resumeFilename}
            </div>
          )}
        </div>
      </label>

      {/* Core Identity & Links */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <h3 className="text-sm font-semibold text-white">Identity & Contact</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {[
            ["Full Name", "full_name", "text"],
            ["Email", "email", "email"],
            ["Phone", "phone", "tel"],
            ["Location (e.g., Bengaluru, India)", "location", "text"],
            ["Headline", "headline", "text"],
            ["Years of Experience", "years_of_experience", "number"],
            ["LinkedIn URL", "linkedin_url", "url"],
            ["GitHub URL", "github_url", "url"],
            ["Portfolio URL", "portfolio_url", "url"],
            ["Notice Period", "notice_period", "text"],
          ].map(([label, key, type]) => (
            <label key={key} className="block space-y-1">
              <span className="text-xs font-medium text-slate-400">{label}</span>
              <input
                type={type}
                value={String((profile as unknown as Record<string, unknown>)[key] ?? "")}
                onChange={(e) => {
                  const val =
                    key === "years_of_experience"
                      ? e.target.value === ""
                        ? null
                        : Number(e.target.value)
                      : e.target.value;
                  setProfile((p) => ({ ...p, [key]: val }));
                }}
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </label>
          ))}
        </div>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-400">Professional Summary</span>
          <textarea
            rows={3}
            value={profile.summary || ""}
            onChange={(e) => setProfile((p) => ({ ...p, summary: e.target.value }))}
            className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
          />
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-400">Skills (comma-separated)</span>
            <input
              type="text"
              value={profile.skills.join(", ")}
              onChange={(e) => setProfile((p) => ({ ...p, skills: parseCsvList(e.target.value) }))}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-400">Target Roles (comma-separated)</span>
            <input
              type="text"
              value={profile.target_roles.join(", ")}
              onChange={(e) =>
                setProfile((p) => ({ ...p, target_roles: parseCsvList(e.target.value) }))
              }
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-400">Preferred Locations</span>
            <input
              type="text"
              value={profile.preferred_locations.join(", ")}
              onChange={(e) =>
                setProfile((p) => ({ ...p, preferred_locations: parseCsvList(e.target.value) }))
              }
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </label>
        </div>
      </section>

      {/* Screening Preferences */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <h3 className="text-sm font-semibold text-white">Screening & Work Authorization Preferences</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-slate-400">Work Authorization</span>
            <input
              type="text"
              value={profile.work_authorization || ""}
              onChange={(e) => setProfile((p) => ({ ...p, work_authorization: e.target.value }))}
              className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
            />
          </label>
          {Object.entries(profile.screening_preferences || {}).map(([key, value]) => (
            <label key={key} className="block space-y-1">
              <span className="text-xs font-medium text-slate-400 capitalize">
                {key.replace(/_/g, " ")}
              </span>
              <input
                type="text"
                value={value}
                onChange={(e) =>
                  setProfile((p) => ({
                    ...p,
                    screening_preferences: {
                      ...(p.screening_preferences || {}),
                      [key]: e.target.value,
                    },
                  }))
                }
                className="w-full rounded-xl bg-slate-950 border border-slate-800 px-3 py-2 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
              />
            </label>
          ))}
        </div>
      </section>

      {/* Experience Snapshot Editor */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Verified Experience</h3>
          <button
            type="button"
            onClick={() =>
              setProfile((p) => ({
                ...p,
                experience: [
                  ...p.experience,
                  {
                    company: "",
                    title: "",
                    location: "",
                    start_date: "",
                    end_date: "",
                    is_current: false,
                    highlights: [],
                  },
                ],
              }))
            }
            className="inline-flex items-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-200 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" /> Add Role
          </button>
        </div>

        {profile.experience.length === 0 ? (
          <p className="text-xs text-slate-500">No experience entries yet. Upload a resume or add manually.</p>
        ) : (
          <div className="space-y-4">
            {profile.experience.map((exp, idx) => (
              <div key={idx} className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
                <div className="flex justify-between items-center">
                  <span className="text-xs font-semibold text-indigo-300">Role #{idx + 1}</span>
                  <button
                    type="button"
                    onClick={() =>
                      setProfile((p) => ({
                        ...p,
                        experience: p.experience.filter((_, i) => i !== idx),
                      }))
                    }
                    className="text-rose-400 hover:text-rose-300 text-xs inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Remove
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    placeholder="Title"
                    value={exp.title}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        experience: p.experience.map((item, i) =>
                          i === idx ? { ...item, title: e.target.value } : item
                        ),
                      }))
                    }
                    className="rounded-lg bg-slate-900 border border-slate-800 px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    placeholder="Company"
                    value={exp.company}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        experience: p.experience.map((item, i) =>
                          i === idx ? { ...item, company: e.target.value } : item
                        ),
                      }))
                    }
                    className="rounded-lg bg-slate-900 border border-slate-800 px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    placeholder="Start Date"
                    value={exp.start_date || ""}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        experience: p.experience.map((item, i) =>
                          i === idx ? { ...item, start_date: e.target.value } : item
                        ),
                      }))
                    }
                    className="rounded-lg bg-slate-900 border border-slate-800 px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    placeholder="End Date"
                    value={exp.end_date || ""}
                    onChange={(e) =>
                      setProfile((p) => ({
                        ...p,
                        experience: p.experience.map((item, i) =>
                          i === idx ? { ...item, end_date: e.target.value } : item
                        ),
                      }))
                    }
                    className="rounded-lg bg-slate-900 border border-slate-800 px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <textarea
                  rows={3}
                  placeholder="One bullet per line"
                  value={exp.highlights.join("\n")}
                  onChange={(e) =>
                    setProfile((p) => ({
                      ...p,
                      experience: p.experience.map((item, i) =>
                        i === idx
                          ? {
                              ...item,
                              highlights: e.target.value
                                .split("\n")
                                .map((l) => l.trim())
                                .filter(Boolean),
                            }
                          : item
                      ),
                    }))
                  }
                  className="w-full rounded-lg bg-slate-900 border border-slate-800 px-3 py-1.5 text-xs text-slate-200"
                />
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
