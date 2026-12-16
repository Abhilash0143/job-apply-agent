import { useEffect, useState } from "react";

interface ProgressLoaderProps {
  active: boolean;
  mode: "tailor" | "discover";
  title?: string;
}

const STAGE_STEPS: Record<"tailor" | "discover", { at: number; label: string }[]> = {
  tailor: [
    { at: 0, label: "Extracting target job description keywords..." },
    { at: 24, label: "Aligning summary, bullets & top 3 projects..." },
    { at: 55, label: "Organizing ATS-friendly single-page layout..." },
    { at: 80, label: "Compiling PDF & calculating keyword match..." },
  ],
  discover: [
    { at: 0, label: "Connecting to direct company ATS career boards..." },
    { at: 28, label: "Scanning global remote & India feeds..." },
    { at: 58, label: "Applying strict experience (≤2 yrs) & location filters..." },
    { at: 84, label: "Scoring top matching roles for your profile..." },
  ],
};

export function ProgressLoader({ active, mode, title }: ProgressLoaderProps) {
  const [percent, setPercent] = useState(6);

  useEffect(() => {
    if (!active) {
      setPercent(6);
      return;
    }
    setPercent(8);
    const interval = window.setInterval(() => {
      setPercent((prev) => {
        if (prev >= 94) return 94;
        const step = prev < 45 ? 7 : prev < 75 ? 4 : 1.5;
        return Math.min(94, Number((prev + step).toFixed(0)));
      });
    }, 550);

    return () => {
      window.clearInterval(interval);
    };
  }, [active, mode]);

  if (!active) return null;

  const steps = STAGE_STEPS[mode];
  const currentStage =
    [...steps].reverse().find((s) => percent >= s.at)?.label || steps[0].label;

  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (percent / 100) * circumference;

  return (
    <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-4 sm:p-5">
      <div className="flex items-center gap-4">
        <div className="relative h-16 w-16 shrink-0 flex items-center justify-center">
          <svg className="h-16 w-16 -rotate-90" viewBox="0 0 64 64" aria-hidden="true">
            <circle
              cx="32"
              cy="32"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="5"
              className="text-blue-100"
            />
            <circle
              cx="32"
              cy="32"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeWidth="5"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              className="text-blue-600 transition-all duration-500 ease-out"
            />
          </svg>
          <span className="absolute text-xs font-bold text-blue-900 tabular-nums">
            {percent}%
          </span>
        </div>

        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs sm:text-sm font-bold text-slate-900">
              {title || (mode === "tailor" ? "Tailoring Resume PDF..." : "Crawling Job Boards...")}
            </h4>
            <span className="text-xs font-semibold text-blue-700 tabular-nums">{percent}%</span>
          </div>

          <div className="h-2 w-full rounded-full bg-blue-100 overflow-hidden">
            <div
              className="h-full bg-blue-600 rounded-full transition-all duration-500 ease-out"
              style={{ width: `${percent}%` }}
            />
          </div>

          <p className="text-[11px] sm:text-xs text-slate-600">{currentStage}</p>
        </div>
      </div>
    </div>
  );
}
