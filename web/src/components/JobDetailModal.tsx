import { JobWorkspace } from "./JobWorkspace";
import type { JobRecord, TailoredResumeRow } from "../types";

interface JobDetailModalProps {
  job: JobRecord | null;
  userId: string;
  accessToken: string;
  initialTailored?: TailoredResumeRow | null;
  onClose: () => void;
  onJobUpdated: (updated: JobRecord) => void;
  onTailoredUpdated?: (jobId: string, row: TailoredResumeRow) => void;
}

export function JobDetailModal({
  job,
  userId,
  accessToken,
  initialTailored,
  onClose,
  onJobUpdated,
  onTailoredUpdated,
}: JobDetailModalProps) {
  if (!job) return null;

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center p-2 sm:p-4 bg-slate-900/45 backdrop-blur-xs">
      <div className="w-full max-w-5xl max-h-[92vh] h-full sm:h-[90vh] bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-2xl flex flex-col">
        <JobWorkspace
          job={job}
          userId={userId}
          accessToken={accessToken}
          initialTailored={initialTailored}
          onJobUpdated={onJobUpdated}
          onTailoredUpdated={onTailoredUpdated}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
