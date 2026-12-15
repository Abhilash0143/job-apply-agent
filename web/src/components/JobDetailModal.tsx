import { JobWorkspace } from "./JobWorkspace";
import type { JobRecord, TailoredResumeRow } from "../types";

interface JobDetailModalProps {
  job: JobRecord | null;
  userId: string;
  accessToken: string;
  candidateName: string;
  initialTailored?: TailoredResumeRow | null;
  onClose: () => void;
  onJobUpdated: (updated: JobRecord) => void;
  onTailoredUpdated?: (jobId: string, row: TailoredResumeRow) => void;
}

export function JobDetailModal({
  job,
  userId,
  accessToken,
  candidateName,
  initialTailored,
  onClose,
  onJobUpdated,
  onTailoredUpdated,
}: JobDetailModalProps) {
  if (!job) return null;

  return (
    <div className="fixed inset-0 z-40 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-900/50 backdrop-blur-xs">
      <div className="w-full max-w-5xl h-[100dvh] sm:h-[90vh] sm:max-h-[92vh] bg-white border-0 sm:border sm:border-slate-200 rounded-none sm:rounded-2xl overflow-hidden shadow-2xl flex flex-col">
        <JobWorkspace
          job={job}
          userId={userId}
          accessToken={accessToken}
          candidateName={candidateName}
          initialTailored={initialTailored}
          onJobUpdated={onJobUpdated}
          onTailoredUpdated={onTailoredUpdated}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
