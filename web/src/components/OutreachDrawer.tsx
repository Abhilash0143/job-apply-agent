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
      setNotice("Saved as Approved to Send via your linked Gmail account.");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Failed to save outreach draft.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-xs">
      <div className="w-full max-w-lg bg-white border-l border-slate-200 h-full flex flex-col shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
              <Mail className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">Hiring Manager Outreach</h3>
              <p className="text-xs text-slate-500">
                {job.title} &middot; {job.company}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-slate-500 py-8">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading outreach draft...
            </div>
          ) : (
            <>
              {row && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs flex items-center justify-between">
                  <span className="text-slate-600">
                    Status: <strong className="text-slate-900">{row.status}</strong>
                  </span>
                  {row.gmail_draft_id && (
                    <span className="text-emerald-700 font-medium">Gmail Draft Saved</span>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-600">Recipient Name</span>
                  <input
                    type="text"
                    value={recipientName}
                    onChange={(e) => setRecipientName(e.target.value)}
                    placeholder="e.g., Ananya Rao"
                    className="w-full rounded-lg bg-white border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-slate-600">Recipient Email</span>
                  <input
                    type="email"
                    value={recipientEmail}
                    onChange={(e) => setRecipientEmail(e.target.value)}
                    placeholder="hiring@company.com"
                    className="w-full rounded-lg bg-white border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-slate-600">Subject</span>
                <input
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full rounded-lg bg-white border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                />
              </label>

              <label className="block space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-600">Email Body</span>
                  <span
                    className={`text-xs ${
                      wordCount > 100 ? "text-amber-600 font-medium" : "text-slate-500"
                    }`}
                  >
                    {wordCount}/100 words
                  </span>
                </div>
                <textarea
                  rows={8}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Write or edit your concise 100-word outreach message..."
                  className="w-full rounded-lg bg-white border border-slate-300 px-3 py-2 text-sm text-slate-900 leading-relaxed focus:outline-none focus:border-blue-600 focus:ring-1 focus:ring-blue-600"
                />
              </label>

              {notice && (
                <div className="rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-800 flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-blue-600" />
                  <span>{notice}</span>
                </div>
              )}
            </>
          )}
        </div>

        <div className="p-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 bg-slate-50">
          <a
            href={gmailComposeUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg bg-white border border-slate-300 hover:bg-slate-50 px-3.5 py-2 text-xs font-semibold text-slate-700"
          >
            <ExternalLink className="h-3.5 w-3.5" /> Open in Gmail
          </a>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void handleApproveAndSend()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
            Approve &amp; Send
          </button>
        </div>
      </div>
    </div>
  );
}
