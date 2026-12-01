// Server-only: 긴급 경보. When a 증상 설문 is submitted, drug-specific danger signs that are new or worse than in the
// patient's previous survey trigger one text to the researcher (URGENT_NOTIFY_TO, else FOLLOWUP_NOTIFY_TO):
// "<이름>님(<번호>번) 기침 0→1, 호흡 곤란 0→1 확인해주세요" (symptoms + grade change, never the free-text comment).
// The same detail is stored in `urgent_alerts` and shown on the admin patient page.
//
// A signal = an item below whose PRO-CTCAE composite grade reaches its `min` and is higher than in the previous
// completed survey (no previous survey counts as 0). Thresholds were set on 2026-12-01 against the surveys so far
// (with every item at ≥ 1, 16 of 36 surveys would have alerted — mostly occasional mild chills or bruising).
// The lists are a starting point to be agreed with the physicians.

import { sql } from "./db";
import { SURVEY_ITEMS } from "./questions";
import { computeItemGrade } from "./proctcaeGrading";
import { sendSms } from "./solapi";

/** `repeat`: alert on every survey at or above `min`, even when the grade is the same as last time. */
export type UrgentRule = { itemId: number; min: number; repeat?: boolean };

/** Checked for every patient: 오한 (fever proxy — PRO-CTCAE has no fever item). */
export const URGENT_COMMON: UrgentRule[] = [{ itemId: 74, min: 2 }];

/**
 * By clinical_info.adc_drug. T-DXd: 호흡 곤란·기침 from Grade 1 on every survey while present (간질성 폐질환 — a
 * persisting symptom matters as much as a new one). T-DM1: 멍·코피 (혈소판 감소·출혈).
 */
export const URGENT_BY_DRUG: Record<string, UrgentRule[]> = {
  "T-DXd": [
    { itemId: 19, min: 1, repeat: true },
    { itemId: 20, min: 1, repeat: true },
  ],
  "T-DM1": [
    { itemId: 73, min: 2 },
    { itemId: 78, min: 2 },
  ],
};

export function urgentRules(drug: string | null | undefined): UrgentRule[] {
  return [...URGENT_COMMON, ...(URGENT_BY_DRUG[String(drug ?? "").trim()] ?? [])];
}

export type UrgentSignal = { itemId: number; term: string; prev: number | null; cur: number };

const shortTerm = (termKo: string) => termKo.replace(/\s*\(.*\)\s*$/, "");

/** Signals in one completed 증상 설문 (compared with the same patient's previous completed one). */
export async function findUrgentSignals(
  sessionId: string
): Promise<{ code: string; name: string; drug: string; signals: UrgentSignal[] } | null> {
  const [s] = await sql`
    SELECT s.patient_code, s.completed_at, ci.adc_drug,
      (SELECT p.name FROM participants p WHERE p.patient_code = s.patient_code ORDER BY p.applied_at LIMIT 1) AS name
    FROM survey_sessions s LEFT JOIN clinical_info ci ON ci.patient_code = s.patient_code
    WHERE s.id = ${sessionId} AND s.survey_type = 'pro_ctcae' AND s.is_complete
  `;
  if (!s?.patient_code) return null;
  const code = String(s.patient_code);
  const drug = String(s.adc_drug ?? "");
  const rules = urgentRules(drug);
  const ids = rules.map((r) => r.itemId);
  const [prev] = await sql`
    SELECT id FROM survey_sessions
    WHERE patient_code = ${code} AND survey_type = 'pro_ctcae' AND is_complete AND id <> ${sessionId}
      AND completed_at < ${s.completed_at}
    ORDER BY completed_at DESC LIMIT 1
  `;
  const sessionIds = prev ? [sessionId, String(prev.id)] : [sessionId];
  const rows = await sql`
    SELECT session_id, item_id, question_key, answer_value FROM survey_answers
    WHERE session_id = ANY(${sessionIds}::uuid[]) AND item_id = ANY(${ids}::int[]) AND answer_value IS NOT NULL
  `;
  const values = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const key = `${r.session_id}|${r.item_id}`;
    values.set(key, { ...(values.get(key) ?? {}), [String(r.question_key)]: Number(r.answer_value) });
  }
  const grade = (sid: string, itemId: number) => {
    const item = SURVEY_ITEMS.find((i) => i.id === itemId);
    const v = values.get(`${sid}|${itemId}`);
    return item && v ? computeItemGrade(item, v) : null;
  };
  const signals: UrgentSignal[] = [];
  for (const { itemId, min, repeat } of rules) {
    const cur = grade(sessionId, itemId);
    const before = prev ? grade(String(prev.id), itemId) : null;
    if (cur !== null && cur >= min && (repeat || cur > (before ?? 0))) {
      signals.push({ itemId, term: shortTerm(SURVEY_ITEMS.find((i) => i.id === itemId)!.termKo), prev: before, cur });
    }
  }
  return { code, name: String(s.name ?? ""), drug, signals };
}

export const describeSignals = (signals: UrgentSignal[]) =>
  signals.map((x) => `${x.term} ${x.prev ?? 0}→${x.cur}`).join(", ");

/**
 * Called right after a 증상 설문 is submitted. Never throws (the patient's submission must not fail because of it).
 * One alert per survey: the `urgent_alerts` row is claimed before sending.
 */
export async function notifyUrgent(sessionId: string): Promise<void> {
  try {
    const found = await findUrgentSignals(sessionId);
    if (!found || found.signals.length === 0) return;
    const claimed = await sql`
      INSERT INTO urgent_alerts (session_id, patient_code, detail)
      VALUES (${sessionId}, ${found.code}, ${describeSignals(found.signals)})
      ON CONFLICT (session_id) DO NOTHING RETURNING session_id
    `;
    if (claimed.length === 0) return;

    const sender = (process.env.SMS_SENDER ?? "").trim();
    const to = (process.env.URGENT_NOTIFY_TO || process.env.FOLLOWUP_NOTIFY_TO || "")
      .split(",")
      .map((n) => n.replace(/[^0-9]/g, ""))
      .filter(Boolean);
    if (!sender || to.length === 0) {
      await sql`UPDATE urgent_alerts SET sms_error = 'SMS_SENDER / URGENT_NOTIFY_TO 미설정' WHERE session_id = ${sessionId}`;
      return;
    }
    const who = found.name.trim() ? `${found.name.trim()}님(${found.code}번)` : `${found.code}번 환자`;
    try {
      await sendSms({ to, from: sender, text: `${who} ${describeSignals(found.signals)} 확인해주세요` });
      await sql`UPDATE urgent_alerts SET sent_at = NOW() WHERE session_id = ${sessionId}`;
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
      console.error("Urgent alert SMS failed:", message);
      await sql`UPDATE urgent_alerts SET sms_error = ${message} WHERE session_id = ${sessionId}`;
    }
  } catch (err) {
    console.error("Urgent alert check failed:", err);
  }
}
