"use client";

// 성생활 확인: asked at the top of the 성기능 section. Only "예" opens the questions that depend on it.

import { SEXUAL_ACTIVITY_OPTIONS, SEXUAL_ACTIVITY_QUESTION, type SexualActivity } from "@/lib/questions";

export default function SexualActivityGate({
  value,
  onChange,
  showError,
}: {
  value: SexualActivity | null;
  onChange: (next: SexualActivity) => void;
  showError: boolean;
}) {
  const invalid = showError && !value;
  return (
    <div id="sexual-activity" className={`card space-y-4 border-2 ${invalid ? "border-red-500" : "border-transparent"}`}>
      <div>
        <p id="sexual-activity-label" className="text-xl font-bold text-gray-900 leading-relaxed break-keep">
          {SEXUAL_ACTIVITY_QUESTION}
        </p>
        <p className="text-base text-gray-700 mt-1">&lsquo;예&rsquo;를 고르시면 관련 문항이 아래에 나타나요.</p>
      </div>
      <div role="radiogroup" aria-labelledby="sexual-activity-label" className="grid gap-2">
        {SEXUAL_ACTIVITY_OPTIONS.map((option) => {
          const selected = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(option.value)}
              className={`w-full min-h-[56px] px-4 py-3 rounded-xl border-2 text-lg font-semibold transition-colors ${
                selected ? "bg-primary-600 border-primary-700 text-white" : "bg-white border-gray-300 text-gray-900 hover:bg-gray-50"
              }`}
            >
              {selected ? `✓ ${option.label}` : option.label}
            </button>
          );
        })}
      </div>
      {invalid && <p className="text-base font-semibold text-red-700">⚠ 이 질문에 답해 주세요.</p>}
    </div>
  );
}
