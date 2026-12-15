import { useEffect, useState } from "react";
import { X, Send, ExternalLink, Mail, Loader2, CheckCircle2 } from "lucide-react";
import { supabase } from "../lib/supabase";
import type { JobRecord, OutreachEmailRow } from "../types";

interface OutreachDrawerProps {
  open: boolean;
  userId: string;
  job: JobRecord;
  onClose: () => void;
}

export function OutreachDrawer({ open, userId, job, onClose }: OutreachDrawerProps) {
  const [row, setRow] = useState<OutreachEmailRow | null>(null);
  const [recipientEmail, setRecipientEmail] = useState("");
  const [recipientName, setRecipientName] = useState("");
  const [subject, setSubject] = useState(`Application for ${job.title} at ${job.company}`);
  const [body, setBody] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !supabase) return;
    let active = true;
    setLoading(true);
    setNotice(null);

    async function loadOutreach() {
      const { data } = await supabase!
        .from("outreach_emails")
        .select("*")
        .eq("user_id", userId)
        .eq("job_id", job.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!active) return;
      if (data) {
        const emailRow = data as OutreachEmailRow;
        setRow(emailRow);
        setRecipientEmail(emailRow.recipient_email || "");
        setRecipientName(emailRow.recipient_name || "");
        setSubject(emailRow.subject || "");
        setBody(emailRow.body || "");
      } else {
        setRow(null);
        setRecipientEmail("");
        setRecipientName("");
        setSubject(`Application for ${job.title} at ${job.company}`);
        setBody("");
      }
      setLoading(false);
    }

    void loadOutreach();
    return () => {
      active = false;
    };
  }, [open, userId, job.id, job.title, job.company]);

  if (!open) return null;

  const wordCount = body.trim() ? body.trim().split(/\s+/).length : 0;

  const gmailComposeUrl = (() => {
    const params = new URLSearchParams({
      view: "cm",
      fs: "1",
      to: recipientEmail.trim(),
      su: subject.trim(),
      body: body.trim(),
    });
    return `https://mail.google.com/mail/?${params.toString()}`;
  })();

  async function handleApproveAndSend() {
    if (!supabase) return;
    if (!recipientEmail.trim()) {
      setNotice("Enter a verified recipient email before approving to send.");
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      if (row) {
        const { data, error } = await supabase
          .from("outreach_emails")
          .update({
            recipient_email: recipientEmail.trim(),
            recipient_name: recipientName.trim() || null,
            subject: subject.trim(),
            body: body.trim(),
            status: "APPROVED_TO_SEND",
          })
          .eq("id", row.id)
          .eq("user_id", userId)
          .select()
          .single();
        if (error) throw error;
        setRow(data as OutreachEmailRow);
      } else {
        const { data, error } = await supabase
          .from("outreach_emails")
          .insert({
            user_id: userId,
            job_id: job.id,
            recipient_email: recipientEmail.trim(),
            recipient_name: recipientName.trim() || null,
            subject: subject.trim(),
            body: body.trim(),
            status: "APPROVED_TO_SEND",
          })
          .select()
          .single();
        if (error) throw error;
        setRow(data as OutreachEmailRow);
      }
      setNotice("Marked APPROVED_TO_SEND. The worker will send via your connected Gmail account.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed to approve outreach.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div className="w-full max-w-lg bg-slate-950 border-l border-slate-800 h-full flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Mail className="h-5 w-5 text-indigo-400" />
            <div>
              <h3 className="text-sm font-bold text-white">Hiring Manager Outreach</h3>
              <p className="text-xs text-slate-400">
                {job.title} @ {job.company}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-slate-400 py-8">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading outreach draft...
            </div>
          ) : (
            <>
              {row && (
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 px-3.5 py-2.5 text-xs flex items-center justify-between">
                  <span className="text-slate-400">
                    Status: <strong className="text-white">{row.status}</strong>
                  </span>
                  {row.gmail_draft_id && (
                    <span className="text-emerald-300">Gmail Draft Saved</span>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-400">Recipient Name</span>
                  <input
                    type="text"
                    value={recipientName}
                    onChange={(e) => setRecipientName(e.target.value)}
                    placeholder="e.g., Ananya Rao"
                    className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-400">Recipient Email</span>
                  <input
                    type="email"
                    value={recipientEmail}
                    onChange={(e) => setRecipientEmail(e.target.value)}
                    placeholder="hiring@company.com"
                    className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-400">Subject</span>
                <input
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-sm text-white focus:outline-none focus:border-indigo-500"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-400">Email Body</span>
                  <span
                    className={`text-xs ${
                      wordCount > 100 ? "text-amber-300" : "text-slate-400"
                    }`}
                  >
                    {wordCount}/100 words
                  </span>
                </div>
                <textarea
                  rows={8}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Write or edit your grounded 100-word outreach message..."
                  className="w-full rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-sm text-slate-100 leading-relaxed focus:outline-none focus:border-indigo-500"
                />
              </label>

              {notice && (
                <div className="rounded-xl border border-indigo-500/40 bg-indigo-500/10 px-3.5 py-2.5 text-xs text-indigo-200 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{notice}</span>
                </div>
              )}
            </>
          )}
        </div>

        <div className="p-4 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-900/60">
          <a
            href={gmailComposeUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-100"
          >
            <ExternalLink className="h-3.5 w-3.5" /> Open in Gmail
          </a>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleApproveAndSend()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            Approve &amp; Send
          </button>
        </div>
      </div>
    </div>
  );
}
