"use client";

import { useEffect, useState, useCallback, useRef, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  loadProCtcaeSession,
  saveNextVisit,
  saveLastDose,
  saveSexualActivity,
  saveProCtcaeAnswers,
  clearProCtcaeAnswers,
  submitProCtcae,
  type ProCtcaeAnswer,
} from "@/lib/actions";
import {
  SURVEY_ITEMS,
  getCategoriesFor,
  getItemsByCategory,
  getTotalQuestionCount,
  itemApplies,
  isOpenForActivity,
  SEXUAL_ACTIVITY_CATEGORY,
  type Sex,
  type SexualActivity,
  SurveyItem,
  QuestionType,
} from "@/lib/questions";
import QuestionItem from "@/components/QuestionItem";
import ProgressBar from "@/components/ProgressBar";
import { useAutosave } from "@/lib/useAutosave";
import NextVisitField, {
  EMPTY_VISIT,
  visitDraftInput,
  visitDraftIsValid,
  type VisitDraft,
} from "@/components/NextVisitField";
import SexualActivityGate from "@/components/SexualActivityGate";
import LastDoseField, {
  EMPTY_DOSE,
  doseDraftInput,
  doseDraftIsValid,
  type DoseDraft,
} from "@/components/LastDoseField";

type AnswerMap = Record<string, number | boolean | null>;

function buildAnswerKey(itemId: number, qKey: string) {
  return `${itemId}-${qKey}`;
}

function noSymptomValue(type: QuestionType): number | boolean {
  return type === "presence" ? false : 0;
}

function isUnanswered(val: unknown) {
  return val === undefined || val === null;
}

type SaveRow = ProCtcaeAnswer;

async function postAnswers(sessionId: string, rows: SaveRow[]) {
  if (rows.length === 0) return;
  const result = await saveProCtcaeAnswers(sessionId, rows);
  if (!result.ok) throw new Error(`save failed (${result.error})`);
}

function SurveyContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const sessionId = searchParams.get("session");

  const [answers, setAnswers] = useState<AnswerMap>({});
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [resumed, setResumed] = useState(false);
  const [categoryIdx, setCategoryIdx] = useState(0);
  // Sex-specific questions (menstrual, erection…) are left out for the other sex.
  const [sex, setSex] = useState<Sex | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorItemIds, setErrorItemIds] = useState<Set<number>>(new Set());
  const [additionalComment, setAdditionalComment] = useState("");
  // 다음 외래 일정 — only asked while no upcoming visit is on file (decided by the server).
  const [askNextVisit, setAskNextVisit] = useState(false);
  const [visit, setVisit] = useState<VisitDraft>(EMPTY_VISIT);
  const [visitError, setVisitError] = useState(false);
  // 적립금 from surveys already completed (this one is not counted).
  const [reward, setReward] = useState(0);
  // 다음 외래 answer is saved as soon as it is valid (not only at submit), so a reload keeps it.
  const visitSave = useAutosave(visit, loaded && askNextVisit && !!sessionId, (v) =>
    saveNextVisit(sessionId!, visitDraftIsValid(v) ? visitDraftInput(v) : null)
  );
  // 마지막 표적항암제 투여일 — asked once, then not again until the next recorded visit has passed.
  const [askLastDose, setAskLastDose] = useState(false);
  const [dose, setDose] = useState<DoseDraft>(EMPTY_DOSE);
  const [doseError, setDoseError] = useState(false);
  const doseSave = useAutosave(dose, loaded && askLastDose && !!sessionId, (v) =>
    saveLastDose(sessionId!, doseDraftIsValid(v) ? doseDraftInput(v) : null)
  );
  // 성생활 확인: items that need sexual activity are shown (and required) only after "예".
  const [activity, setActivity] = useState<SexualActivity | null>(null);
  const [activityError, setActivityError] = useState(false);
  const firstErrorRef = useRef<HTMLDivElement>(null);

  const categories = getCategoriesFor(sex);
  const visibleItems = (category: string) =>
    getItemsByCategory(category, sex).filter((item) => isOpenForActivity(item.id, activity));
  const closedQuestionCount = SURVEY_ITEMS.filter(
    (item) => itemApplies(item.id, sex) && !isOpenForActivity(item.id, activity)
  ).reduce((sum, item) => sum + item.questions.length, 0);
  const totalQuestions = getTotalQuestionCount(sex) - closedQuestionCount;
  const answeredCount = Object.entries(answers).filter(([key, v]) => {
    const itemId = Number(key.split("-")[0]);
    return !isUnanswered(v) && itemApplies(itemId, sex) && isOpenForActivity(itemId, activity);
  }).length;

  const currentCategory = categories[categoryIdx];
  const currentItems = visibleItems(currentCategory);
  const gateHere = currentCategory === SEXUAL_ACTIVITY_CATEGORY;

  // Load whatever was already saved for this session so a patient who left
  // mid-survey picks up where they stopped.
  useEffect(() => {
    if (!sessionId) {
      router.replace("/");
      return;
    }
    let cancelled = false;
    (async () => {
      const res = await loadProCtcaeSession(sessionId).catch((err) => {
        console.error(err);
        return null;
      });
      if (cancelled) return;
      if (!res) {
        setLoadFailed(true);
        return;
      }
      if (res.status !== "ok") {
        router.replace(res.status === "complete" ? `/survey/complete?session=${sessionId}` : "/");
        return;
      }
      const map: AnswerMap = {};
      res.answers.forEach((r) => {
        map[buildAnswerKey(r.item_id, r.question_key)] = r.value;
      });
      const loadedSex = res.sex ?? null;
      const cats = getCategoriesFor(loadedSex);
      const loadedActivity = res.sexualActivity;
      const firstOpen = cats.findIndex(
        (cat) =>
          (cat === SEXUAL_ACTIVITY_CATEGORY && !loadedActivity) ||
          getItemsByCategory(cat, loadedSex)
            .filter((item) => isOpenForActivity(item.id, loadedActivity))
            .some((item) => item.questions.some((q) => isUnanswered(map[buildAnswerKey(item.id, q.key)])))
      );
      setActivity(loadedActivity);
      setAnswers(map);
      setSex(loadedSex);
      setAskNextVisit(res.askNextVisit);
      setAskLastDose(res.askLastDose);
      setReward(res.rewardSoFar);
      setCategoryIdx(firstOpen === -1 ? cats.length - 1 : firstOpen);
      setResumed(Object.keys(map).length > 0);
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, router]);

  // Reset errors when category changes
  useEffect(() => {
    setErrorItemIds(new Set());
  }, [categoryIdx]);

  // Scroll to first error after state update
  useEffect(() => {
    if (errorItemIds.size > 0 && firstErrorRef.current) {
      firstErrorRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [errorItemIds]);

  // Writes run one at a time, in tap order — two quick taps on the same
  // question must not land out of order and leave the older value saved.
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  function enqueueSave<T>(task: () => Promise<T>): Promise<T> {
    const run = saveQueue.current.catch(() => undefined).then(task);
    saveQueue.current = run;
    return run;
  }

  // Every tap is saved right away (not just on "다음"), so leaving the page
  // at any point loses nothing. A failure only shows a notice here — the
  // category save on "다음"/"제출" retries and blocks if it still fails.
  function saveInBackground(rows: SaveRow[]) {
    if (!sessionId) return;
    enqueueSave(() => postAnswers(sessionId, rows))
      .then(() => setSaveFailed(false))
      .catch((err) => {
        console.error(err);
        setSaveFailed(true);
      });
  }

  function handleAnswer(itemId: number, qKey: string, value: number | boolean) {
    const key = buildAnswerKey(itemId, qKey);
    setAnswers((prev) => ({ ...prev, [key]: value }));
    saveInBackground([{ item_id: itemId, question_key: qKey, value }]);
    // Clear error for this item if all its questions are now answered
    setErrorItemIds((prev) => {
      const item = SURVEY_ITEMS.find((i) => i.id === itemId);
      if (!item) return prev;
      const allAnswered = item.questions.every((q) => {
        const k = buildAnswerKey(item.id, q.key);
        return k === key ? true : !isUnanswered(answers[k]);
      });
      if (allAnswered) {
        const next = new Set(prev);
        next.delete(itemId);
        return next;
      }
      return prev;
    });
  }

  function handleActivity(value: SexualActivity) {
    setActivity(value);
    setActivityError(false);
    setErrorItemIds(new Set());
    if (value !== "yes") {
      // Drop what was entered for the items that just closed (the server deletes them too).
      setAnswers((prev) =>
        Object.fromEntries(Object.entries(prev).filter(([key]) => isOpenForActivity(Number(key.split("-")[0]), value)))
      );
    }
    if (!sessionId) return;
    // Same queue as the answers, so an earlier tap can never be written after this.
    enqueueSave(async () => {
      const result = await saveSexualActivity(sessionId, value);
      if (!result.ok) throw new Error(`save failed (${result.error})`);
    })
      .then(() => setSaveFailed(false))
      .catch((err) => {
        console.error(err);
        setSaveFailed(true);
      });
  }

  /** True (and shows the warning) when the gate on this screen still needs an answer. */
  function blockedByGate(): boolean {
    if (!gateHere || activity) return false;
    setActivityError(true);
    document.getElementById("sexual-activity")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return true;
  }

  // "모두 증상 없음" toggle
  const isAllNone = currentItems.every((item) =>
    item.questions.every((q) => {
      const val = answers[buildAnswerKey(item.id, q.key)];
      return val === noSymptomValue(q.type);
    })
  );

  function handleAllNone(checked: boolean) {
    setAnswers((prev) => {
      const next = { ...prev };
      currentItems.forEach((item) => {
        item.questions.forEach((q) => {
          const key = buildAnswerKey(item.id, q.key);
          if (checked) {
            next[key] = noSymptomValue(q.type);
          } else {
            delete next[key];
          }
        });
      });
      return next;
    });
    const questions = currentItems.flatMap((item) =>
      item.questions.map((q) => ({ item_id: item.id, question_key: q.key, value: noSymptomValue(q.type) }))
    );
    if (checked) {
      setErrorItemIds(new Set());
      saveInBackground(questions);
    } else if (sessionId) {
      // Remove them server-side too, or they'd reappear as "없음" on resume.
      enqueueSave(() => clearProCtcaeAnswers(sessionId, questions))
        .then((r) => {
          if (!r.ok) setSaveFailed(true);
        })
        .catch(() => setSaveFailed(true));
    }
  }

  function getUnansweredItems(items: SurveyItem[]) {
    return items.filter((item) =>
      item.questions.some((q) => isUnanswered(answers[buildAnswerKey(item.id, q.key)]))
    );
  }

  const saveCurrentCategory = useCallback(async () => {
    if (!sessionId) return;
    setSaving(true);
    try {
      const rows: SaveRow[] = currentItems.flatMap((item) =>
        item.questions.flatMap((q) => {
          const val = answers[buildAnswerKey(item.id, q.key)];
          return isUnanswered(val) ? [] : [{ item_id: item.id, question_key: q.key, value: val as number | boolean }];
        })
      );
      await enqueueSave(() => postAnswers(sessionId, rows));
      setSaveFailed(false);
    } finally {
      setSaving(false);
    }
  }, [sessionId, currentItems, answers]);

  async function handleNext() {
    if (categoryIdx === 0 && askLastDose && !doseDraftIsValid(dose)) {
      setDoseError(true);
      document.getElementById("last-dose")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (categoryIdx === 0 && askNextVisit && !visitDraftIsValid(visit)) {
      setVisitError(true);
      document.getElementById("next-visit")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (blockedByGate()) return;
    const unanswered = getUnansweredItems(currentItems);
    if (unanswered.length > 0) {
      const ids = new Set(unanswered.map((i) => i.id));
      setErrorItemIds(ids);
      // firstErrorRef scroll is triggered via useEffect
      return;
    }
    setErrorItemIds(new Set());
    try {
      await saveCurrentCategory();
    } catch (err) {
      console.error(err);
      setSaveFailed(true);
      alert("답변 저장에 실패했습니다. 인터넷 연결을 확인하고 다시 눌러 주세요.");
      return;
    }
    setCategoryIdx((i) => i + 1);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function handlePrev() {
    // Going back shouldn't be blocked by a save error; every answer was
    // already sent individually, and "다음" will retry this category.
    await saveCurrentCategory().catch(() => setSaveFailed(true));
    setCategoryIdx((i) => i - 1);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function handleSubmit() {
    if (!sessionId) return;
    if (blockedByGate()) return;
    const unanswered = getUnansweredItems(currentItems);
    if (unanswered.length > 0) {
      const ids = new Set(unanswered.map((i) => i.id));
      setErrorItemIds(ids);
      return;
    }
    const firstOpen = categories.findIndex(
      (cat) => (cat === SEXUAL_ACTIVITY_CATEGORY && !activity) || getUnansweredItems(visibleItems(cat)).length > 0
    );
    if (firstOpen !== -1) {
      alert(`'${categories[firstOpen]}' 영역에 답하지 않은 문항이 있어요. 해당 영역으로 이동합니다.`);
      setCategoryIdx(firstOpen);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (askLastDose && !doseDraftIsValid(dose)) {
      setDoseError(true);
      document.getElementById("last-dose")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (askNextVisit && !visitDraftIsValid(visit)) {
      setVisitError(true);
      document.getElementById("next-visit")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    setSubmitting(true);
    try {
      await saveCurrentCategory();
      const result = await submitProCtcae(
        sessionId,
        additionalComment,
        askNextVisit ? visitDraftInput(visit) : null,
        askLastDose ? doseDraftInput(dose) : null
      );
      if (!result.ok) throw new Error(result.error);
      router.push(`/survey/complete?session=${sessionId}`);
    } catch (err) {
      console.error(err);
      alert("제출 중 오류가 발생했습니다. 다시 시도해 주세요.");
      setSubmitting(false);
    }
  }

  const isLast = categoryIdx === categories.length - 1;
  const unansweredCount = getUnansweredItems(currentItems).length;
  // 마지막 화면 제출 전에 아직 입력되지 않은 필수 질문 (첫 화면에 있던 것을 마지막에도 보여 준다)
  const missingDose = askLastDose && !doseDraftIsValid(dose);
  const missingVisit = askNextVisit && !visitDraftIsValid(visit);
  const submitLabel = unansweredCount > 0
    ? `답하지 않은 문항이 ${unansweredCount}개 있어요`
    : missingVisit
    ? "다음 외래 일정을 입력해 주세요"
    : missingDose
    ? "마지막 투여일을 입력해 주세요"
    : "설문 완료 및 제출 ✓";

  // 모든 문항에 답했는지 (어느 화면에 있든). 답은 다 했는데 제출을 안 누르는 경우가 있어 안내를 띄운다.
  const allAnswered =
    loaded &&
    categories.every(
      (cat) => !(cat === SEXUAL_ACTIVITY_CATEGORY && !activity) && getUnansweredItems(visibleItems(cat)).length === 0
    );

  let firstErrorSet = false;

  if (!sessionId) return null;
  if (loadFailed) {
    return (
      <div className="text-center py-20 space-y-4">
        <p className="text-lg text-gray-800">설문을 불러오지 못했어요. 인터넷 연결을 확인해 주세요.</p>
        <button
          onClick={() => window.location.reload()}
          className="min-h-[56px] px-6 rounded-xl bg-primary-600 text-white text-lg font-bold"
        >
          다시 시도
        </button>
      </div>
    );
  }
  if (!loaded) {
    return <p className="text-center text-lg text-gray-600 py-20">설문을 불러오는 중...</p>;
  }

  return (
    <div className="space-y-6">
      {/* 적립금: 지금까지 완료한 설문 기준 (이번 설문 제외) */}
      <div className="bg-amber-50 border-2 border-amber-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
        <div>
          <p className="text-base font-semibold text-amber-950">지금까지 쌓인 적립금</p>
          <p className="text-sm text-amber-900">이번 설문은 제외한 금액이에요.</p>
        </div>
        <p className="text-2xl font-bold text-amber-950 whitespace-nowrap">{reward.toLocaleString("ko-KR")}원</p>
      </div>

      {resumed && (
        <div className="bg-primary-50 border-2 border-primary-200 rounded-xl px-4 py-3 text-base text-primary-900">
          이전에 답하신 내용을 불러왔어요. 이어서 진행해 주세요.
        </div>
      )}

      <p className={`text-sm text-center ${saveFailed || visitSave === "error" || doseSave === "error" ? "text-red-700 font-semibold" : "text-gray-600"}`} aria-live="polite">
        {saveFailed || visitSave === "error" || doseSave === "error"
          ? "⚠ 저장되지 않았어요. 인터넷 연결을 확인해 주세요."
          : saving || visitSave === "saving" || doseSave === "saving"
            ? "저장 중…"
            : "✓ 답을 고르면 자동으로 저장돼요. 중간에 나가도 이어서 할 수 있어요."}
      </p>

      {saveFailed && (
        <div className="bg-red-50 border-2 border-red-300 rounded-xl px-4 py-3 text-base text-red-800">
          ⚠ 답변이 저장되지 않았어요. 인터넷 연결을 확인해 주세요.
        </div>
      )}

      {/* 마지막 표적항암제 투여일 (first screen) */}
      {categoryIdx === 0 && askLastDose && (
        <LastDoseField
          value={dose}
          onChange={(v) => {
            setDose(v);
            setDoseError(false);
          }}
          showError={doseError}
        />
      )}

      {/* 다음 외래 일정 (first screen) */}
      {categoryIdx === 0 && askNextVisit && (
        <NextVisitField
          value={visit}
          onChange={(v) => {
            setVisit(v);
            setVisitError(false);
          }}
          showError={visitError}
        />
      )}

      {/* Progress */}
      <div className="card space-y-3">
        <ProgressBar current={answeredCount} total={totalQuestions} />
        <div className="flex items-end justify-between gap-3">
          <div>
            <p className="text-base text-gray-700">
              전체 {categories.length}개 영역 중 {categoryIdx + 1}번째
            </p>
            <p className="text-xl font-bold text-gray-900">{currentCategory}</p>
          </div>
          {saving && <span className="text-sm text-primary-700 animate-pulse">저장 중…</span>}
        </div>
        <p className="text-base text-gray-700">
          답변은 누르실 때마다 자동 저장됩니다. 중간에 나가셔도 다시 들어오시면 이어서 하실 수 있어요.
        </p>
        <div className="hidden sm:flex gap-1.5 flex-wrap">
          {categories.map((cat, i) => {
            const done =
              !(cat === SEXUAL_ACTIVITY_CATEGORY && !activity) &&
              visibleItems(cat).every((item) =>
                item.questions.every((q) => !isUnanswered(answers[buildAnswerKey(item.id, q.key)]))
              );
            return (
              <span
                key={cat}
                className={`px-2.5 py-1 rounded-full text-sm font-medium ${
                  i === categoryIdx
                    ? "bg-primary-600 text-white"
                    : done
                    ? "bg-green-100 text-green-800"
                    : "bg-gray-100 text-gray-700"
                }`}
              >
                {cat}
              </span>
            );
          })}
        </div>
      </div>

      {/* 성생활 확인 (성기능 영역 맨 위) */}
      {gateHere && <SexualActivityGate value={activity} onChange={handleActivity} showError={activityError} />}

      {/* 모두 증상 없음 */}
      <div className="card space-y-3">
        <p className="text-lg text-gray-800">이 영역의 증상이 모두 없으셨나요?</p>
        <button
          type="button"
          onClick={() => handleAllNone(!isAllNone)}
          aria-pressed={isAllNone}
          className={`w-full min-h-[56px] px-4 py-3 rounded-xl border-2 text-lg font-bold transition-colors ${
            isAllNone
              ? "bg-primary-600 border-primary-700 text-white"
              : "bg-white border-primary-600 text-primary-700 hover:bg-primary-50"
          }`}
        >
          {isAllNone ? "✓ 모두 '없음'으로 선택됨 (다시 누르면 취소)" : "이 영역 증상이 모두 없었어요"}
        </button>
      </div>

      {/* 미응답 경고 */}
      {errorItemIds.size > 0 && (
        <div className="bg-amber-50 border-2 border-amber-300 rounded-xl px-4 py-3 text-base text-amber-900">
          ⚠ 답하지 않은 문항이 <strong>{errorItemIds.size}개</strong> 있어요. 빨간 테두리 문항에 답해 주세요.
        </div>
      )}

      {/* Items */}
      <div className="space-y-4">
        {currentItems.map((item) => {
          const hasError = errorItemIds.has(item.id);
          const isFirstError = hasError && !firstErrorSet;
          if (isFirstError) firstErrorSet = true;

          return (
            <div
              key={item.id}
              id={`item-${item.id}`}
              ref={isFirstError ? firstErrorRef : undefined}
              className={`bg-white rounded-2xl shadow-sm border-2 p-4 sm:p-5 space-y-5 transition-colors ${
                hasError ? "border-red-500" : "border-transparent"
              }`}
            >
              <div className="flex items-start gap-3">
                <span className={`mt-0.5 w-8 h-8 rounded-full text-base font-bold flex items-center justify-center flex-shrink-0 ${
                  hasError ? "bg-red-100 text-red-700" : "bg-primary-100 text-primary-800"
                }`}>
                  {item.id}
                </span>
                <p className="text-xl font-bold text-gray-900 break-keep">{item.termKo}</p>
              </div>

              {hasError && (
                <p className="text-base font-semibold text-red-700">⚠ 이 문항에 답해 주세요</p>
              )}

              <div className="space-y-7 sm:pl-11">
                {item.questions.map((q) => {
                  const key = buildAnswerKey(item.id, q.key);
                  return (
                    <QuestionItem
                      key={key}
                      itemId={item.id}
                      question={q}
                      value={answers[key] ?? null}
                      onChange={(val) => handleAnswer(item.id, q.key, val)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* 마지막 화면에서도 같은 질문을 보여 준다 (첫 화면을 지나쳤거나 이어서 작성하는 경우) */}
      {isLast && categoryIdx > 0 && askLastDose && (
        <LastDoseField
          value={dose}
          onChange={(v) => {
            setDose(v);
            setDoseError(false);
          }}
          showError={doseError}
        />
      )}
      {isLast && categoryIdx > 0 && askNextVisit && (
        <NextVisitField
          value={visit}
          onChange={(v) => {
            setVisit(v);
            setVisitError(false);
          }}
          showError={visitError}
        />
      )}

      {/* 추가 의견 (선택) */}
      {isLast && (
        <div className="card space-y-3">
          <div>
            <p className="text-lg font-semibold text-gray-900 leading-relaxed break-keep">
              지난 일주일 동안 위에 답변하신 증상(부작용) 외에, 일상생활이나 재택 자가 관리 과정에서 의료진에게 추가로 알리고 싶거나 환자분이 느끼신 구체적인 어려움(신체적 고통, 정서적 스트레스, 생활의 제약 등)이 있다면 자유롭게 적어주십시오.
            </p>
            <p className="text-base text-gray-700 mt-1">선택 사항입니다. 해당 사항이 없으면 비워두셔도 됩니다.</p>
          </div>
          <textarea
            value={additionalComment}
            onChange={(e) => setAdditionalComment(e.target.value)}
            rows={5}
            placeholder="자유롭게 적어주세요 (선택 사항)"
            className="w-full px-3 py-3 border-2 border-gray-300 rounded-xl text-lg focus:outline-none focus:ring-2 focus:ring-primary-400 resize-y"
          />
        </div>
      )}

      {/* Nav */}
      <div className="flex gap-3">
        {categoryIdx > 0 && (
          <button
            onClick={handlePrev}
            className="flex-1 min-h-[64px] border-2 border-gray-400 rounded-xl text-lg text-gray-800 font-semibold hover:bg-gray-50 transition-colors"
          >
            ← 이전
          </button>
        )}
        {!isLast ? (
          <button
            onClick={handleNext}
            className={`flex-[2] min-h-[64px] px-2 text-lg text-white font-bold rounded-xl transition-colors ${
              unansweredCount > 0
                ? "bg-amber-600 hover:bg-amber-700"
                : "bg-primary-600 hover:bg-primary-700"
            }`}
          >
            {unansweredCount > 0 ? `답하지 않은 문항이 ${unansweredCount}개 있어요` : "다음 →"}
          </button>
        ) : (
          <button
            onClick={handleSubmit}
            disabled={submitting}
            className={`flex-[2] min-h-[64px] px-2 text-lg text-white font-bold rounded-xl transition-colors ${
              unansweredCount > 0 || missingDose || missingVisit
                ? "bg-amber-600 hover:bg-amber-700"
                : "bg-green-600 hover:bg-green-700"
            } disabled:bg-gray-200 disabled:text-gray-500`}
          >
            {submitting ? "제출 중..." : submitLabel}
          </button>
        )}
      </div>

      {/* 다 답했으면 화면 아래에 계속 보이는 제출 안내 (오른쪽 아래 문의 버튼 자리는 비워 둔다) */}
      {allAnswered && !submitting && (
        <div className="sticky bottom-3 z-30 mr-16 rounded-2xl border-2 border-green-600 bg-white p-3 shadow-xl space-y-2">
          <p className="text-base font-bold text-gray-900 break-keep">
            모든 문항에 답하셨어요. <span className="text-red-600">제출해야 끝나요.</span>
          </p>
          <button
            type="button"
            onClick={() => {
              if (!isLast) {
                // 자유의견 칸이 있는 마지막 화면으로 먼저 보낸다
                setCategoryIdx(categories.length - 1);
                window.scrollTo({ top: 0, behavior: "smooth" });
              } else {
                handleSubmit();
              }
            }}
            className="w-full min-h-[56px] rounded-xl bg-green-600 hover:bg-green-700 text-white text-lg font-bold"
          >
            {!isLast ? "마지막 화면으로 가서 제출하기 →" : submitLabel}
          </button>
        </div>
      )}
    </div>
  );
}

export default function SurveyPage() {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center py-20 text-gray-400">
        설문을 불러오는 중...
      </div>
    }>
      <SurveyContent />
    </Suspense>
  );
}
