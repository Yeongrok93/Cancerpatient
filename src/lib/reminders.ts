// Weekly 증상 설문 reminder text. Server-only; called from /api/cron/reminders.
//
// Who gets one: participants a researcher has ticked as 연구참여 확인 (enrolled),
// who have a participant code, a valid mobile number and a survey link token.
// When: 7 days after their most recent completed 증상 설문 (KST date). The cron
// runs once a day, so a missed run is retried on the next two days; after that
// the reminder for that completion is dropped rather than sent late.
// Once per completion: reminder_log has a unique row per (participant, kind, cycle date).

import { sql } from "./db";
import { sendSms } from "./solapi";
import { kstToday, qlqWindow } from "./surveySchedule";
import { patientLabel } from "./patientLabel";
import { rewardTotal } from "./rewards";
import { runDailyDigest, phoneList, type DigestResult, type DigestExtra } from "./dailyDigest";

export const REMINDER_AFTER_DAYS = 7;
const LATE_GRACE_DAYS = 2;
// Days after the reminder on which the researcher is told about a survey that is still not in. On day 1 only
// patients with no saved answer are listed; from day 3 on, so are those who started but did not submit.
export const FOLLOWUP_DAYS = [1, 3, 4, 5];
const UNSUBMITTED_FROM_DAY = 3;
const FOLLOWUP_WINDOW_DAYS = 6; // …but not for reminders older than this
const followupKind = (day: number) => (day === 1 ? "pro_followup" : `pro_followup${day}`);
const SITE_URL = (process.env.SITE_URL ?? "https://cancerpatient.vercel.app").replace(/\/+$/, "");

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10);
}

export function buildReminderText(totalWon: number, link: string): string {
  const amount = totalWon.toLocaleString("ko-KR");
  return [
    "안녕하세요! 한주간 잘 지내셨나요?",
    "이번주 설문 작성 부탁드립니다",
    "문의사항 있으면 언제든 알려주세요",
    "",
    `현재 적립금 : ${amount}원`,
    "",
    link,
  ].join("\n");
}

export type ReminderResult = {
  today: string;
  dryRun: boolean;
  sent: { patient_code: string; amount: number }[];
  would_send: { patient_code: string; amount: number; text: string }[];
  skipped: { patient_code: string; reason: string }[];
  failed: { patient_code: string; error: string }[];
  followup?: FollowupResult;
  digest?: DigestResult;
};

export type FollowupResult = {
  /** Participants the researcher was (or, in a dry run, would be) told about. */
  patients: string[];
  sent: boolean;
  text?: string;
  error?: string;
};

export async function runReminders(opts: { dryRun?: boolean; today?: string } = {}): Promise<ReminderResult> {
  const dryRun = !!opts.dryRun;
  const today = opts.today ?? kstToday();
  const result: ReminderResult = { today, dryRun, sent: [], would_send: [], skipped: [], failed: [] };

  const sender = (process.env.SMS_SENDER ?? "").trim();
  if (!sender && !dryRun) throw new Error("SMS_SENDER 환경변수가 설정되지 않았습니다.");

  const rows = await sql`
    SELECT p.id, p.patient_code, p.contact, p.access_token,
      (SELECT (max(s.completed_at) AT TIME ZONE 'Asia/Seoul')::date::text
         FROM survey_sessions s
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'pro_ctcae' AND s.is_complete) AS last_done,
      (SELECT count(*)::int FROM survey_sessions s
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'pro_ctcae' AND s.is_complete) AS done_count,
      (SELECT count(*)::int FROM survey_sessions s
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'qlq_c30' AND s.is_complete) AS qlq_count,
      (SELECT (min(s.completed_at) AT TIME ZONE 'Asia/Seoul')::date::text FROM survey_sessions s
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'qlq_c30' AND s.is_complete) AS first_qlq,
      p.study_start_date::text AS start_date,
      p.next_reminder_on::text AS next_on
    FROM participants p
    WHERE p.enrolled = TRUE AND p.withdrawn_on IS NULL AND p.patient_code IS NOT NULL AND p.access_token IS NOT NULL
      AND p.research_types LIKE '%설문조사%'
  `;

  for (const r of rows) {
    const code = String(r.patient_code);
    const lastDone: string | null = r.last_done;
    // A one-off date set by the researcher replaces "7 days after the last survey" — unless the participant has
    // completed a survey on or after that date, in which case the normal schedule applies again.
    const override: string | null = r.next_on && !(lastDone && lastDone >= r.next_on) ? r.next_on : null;
    if (!lastDone && !override) { result.skipped.push({ patient_code: code, reason: "완료한 증상 설문 없음" }); continue; }
    // reminder_log key: the override date (a new cycle) or the completed survey's date.
    const cycle = (override ?? lastDone) as string;

    const due = override ?? addDays(lastDone as string, REMINDER_AFTER_DAYS);
    if (today < due) { result.skipped.push({ patient_code: code, reason: `발송 예정일 ${due}` }); continue; }
    if (today > addDays(due, LATE_GRACE_DAYS)) { result.skipped.push({ patient_code: code, reason: "발송 기한 지남" }); continue; }

    const phone = String(r.contact ?? "").replace(/\D/g, "");
    if (!/^01\d{8,9}$/.test(phone)) { result.skipped.push({ patient_code: code, reason: "연락처 형식 오류" }); continue; }

    // The Baseline 삶의 질 설문 (the one filled before the first 12-week window) is not paid.
    const hasBaseline = r.first_qlq && (!r.start_date || r.first_qlq < qlqWindow(r.start_date, 1).from);
    const amount = rewardTotal(Number(r.done_count), Number(r.qlq_count) - (hasBaseline ? 1 : 0));
    const text = buildReminderText(amount, `${SITE_URL}/s/${r.access_token}/pro`);

    if (dryRun) {
      const [sentAlready] = await sql`
        SELECT 1 FROM reminder_log WHERE participant_id = ${r.id} AND kind = 'pro_weekly' AND cycle_date = ${cycle}::date
      `;
      if (sentAlready) result.skipped.push({ patient_code: code, reason: "이미 발송함" });
      else result.would_send.push({ patient_code: code, amount, text: text.replace(r.access_token, "<token>") });
      continue;
    }

    // Claim the (participant, cycle) first so two overlapping runs can't both send.
    const claimed = await sql`
      INSERT INTO reminder_log (participant_id, kind, cycle_date)
      VALUES (${r.id}, 'pro_weekly', ${cycle}::date)
      ON CONFLICT DO NOTHING
      RETURNING id
    `;
    if (claimed.length === 0) { result.skipped.push({ patient_code: code, reason: "이미 발송함" }); continue; }

    try {
      await sendSms({ to: phone, from: sender, text });
      result.sent.push({ patient_code: code, amount });
      if (override) await sql`UPDATE participants SET next_reminder_on = NULL WHERE id = ${r.id}`;
    } catch (err) {
      await sql`DELETE FROM reminder_log WHERE id = ${claimed[0].id}`; // let the next run retry
      const message = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
      console.error(`Reminder SMS failed for ${code}:`, message);
      result.failed.push({ patient_code: code, error: message });
    }
  }

  // The 미제출 알림 rides in the 아침 요약 when it can (weekday, same numbers); otherwise it is sent on its own.
  let extra: DigestExtra | undefined;
  const digestWith = async (e: DigestExtra) => {
    extra = e;
    result.digest = await runDailyDigest(today, dryRun, e);
    return !!result.digest.withExtra && (dryRun || result.digest.sent);
  };
  try {
    result.followup = await runFollowups(today, dryRun, digestWith);
  } catch (err) {
    console.error("Follow-up check failed:", err);
    result.followup = { patients: [], sent: false, error: err instanceof Error ? err.message.slice(0, 300) : "unknown error" };
  }
  try {
    if (!extra) result.digest = await runDailyDigest(today, dryRun);
  } catch (err) {
    console.error("Daily digest failed:", err);
    result.digest = { sent: false, error: err instanceof Error ? err.message.slice(0, 300) : "unknown error" };
  }
  return result;
}

/**
 * 1, 3, 4 and 5 days (KST dates) after a weekly reminder: patients who have not completed the 증상 설문 → one
 * text to the researcher(s) in FOLLOWUP_NOTIFY_TO listing who may need a call. On day 1 a survey that was started
 * (any saved answer) is left out; from day 3 it is listed with how far it got. A missed cron run sends only the
 * latest due step. Once per reminder and step: reminder_log gets a 'pro_followup' / 'pro_followup3' /
 * 'pro_followup4' / 'pro_followup5' row with the same cycle_date.
 */
async function runFollowups(
  today: string,
  dryRun: boolean,
  inDigest: (extra: DigestExtra) => Promise<boolean>
): Promise<FollowupResult> {
  const candidates = await sql`
    SELECT r.participant_id, r.cycle_date::text AS cycle, p.name, p.patient_code,
      ${today}::date - (r.sent_at AT TIME ZONE 'Asia/Seoul')::date AS days,
      ARRAY(SELECT f.kind FROM reminder_log f
             WHERE f.participant_id = r.participant_id AND f.cycle_date = r.cycle_date) AS logged,
      -- Symptoms saved in an unsubmitted survey. The survey reopens a day before the reminder, so answers
      -- saved shortly before it count too.
      (SELECT count(DISTINCT a.item_id)::int FROM survey_answers a JOIN survey_sessions s ON s.id = a.session_id
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'pro_ctcae' AND NOT s.is_complete
          AND a.created_at > r.sent_at - INTERVAL '2 days') AS saved
    FROM reminder_log r JOIN participants p ON p.id = r.participant_id
    WHERE r.kind = 'pro_weekly' AND p.enrolled = TRUE AND p.withdrawn_on IS NULL AND p.patient_code IS NOT NULL
      AND (r.sent_at AT TIME ZONE 'Asia/Seoul')::date + ${FOLLOWUP_WINDOW_DAYS}::int >= ${today}::date
      AND NOT EXISTS (
        SELECT 1 FROM survey_sessions s
        WHERE s.patient_code = p.patient_code AND s.survey_type = 'pro_ctcae' AND s.is_complete AND s.completed_at > r.sent_at)
    ORDER BY p.patient_code
  `;
  const rows = candidates.flatMap((r) => {
    const step = FOLLOWUP_DAYS.filter((d) => d <= Number(r.days)).pop();
    const saved = Number(r.saved);
    if (!step || (saved > 0 && step < UNSUBMITTED_FROM_DAY) || (r.logged as string[]).includes(followupKind(step))) return [];
    const progress = saved > 0 ? `${saved}개 증상 저장, 제출 안 함` : "저장 없음";
    return [{ participant_id: r.participant_id, cycle: String(r.cycle), step, label: `${patientLabel(String(r.patient_code), String(r.name ?? ""))} ${r.days}일째 (${progress})` }];
  });
  if (rows.length === 0) return { patients: [], sent: false };

  const message = (list: string[]) => ["[미제출 안내] 설문 문자 발송 후 아직 제출되지 않았습니다.", ...list].join("\n");
  const labels = rows.map((r) => r.label);
  const text = message(labels);
  const to = phoneList(process.env.FOLLOWUP_NOTIFY_TO);
  if (dryRun) {
    await inDigest({ text, to });
    return { patients: labels, sent: false, text };
  }

  const sender = (process.env.SMS_SENDER ?? "").trim();
  if (!sender || to.length === 0) {
    return { patients: labels, sent: false, error: "SMS_SENDER / FOLLOWUP_NOTIFY_TO 환경변수가 설정되지 않았습니다." };
  }

  // Claim first so two overlapping runs can't both notify; release on failure so the next run retries.
  const claimedIds: string[] = [];
  const claimedLabels: string[] = [];
  for (let i = 0; i < rows.length; i++) {
    const claimed = await sql`
      INSERT INTO reminder_log (participant_id, kind, cycle_date)
      VALUES (${rows[i].participant_id}, ${followupKind(rows[i].step)}, ${rows[i].cycle}::date)
      ON CONFLICT DO NOTHING RETURNING id
    `;
    if (claimed.length > 0) {
      claimedIds.push(claimed[0].id);
      claimedLabels.push(labels[i]);
    }
  }
  if (claimedIds.length === 0) return { patients: [], sent: false };

  const finalText = message(claimedLabels);
  try {
    // A digest that fails or does not carry it falls through to a text of its own.
    const carried = await inDigest({ text: finalText, to }).catch((err) => {
      console.error("Daily digest failed:", err);
      return false;
    });
    if (!carried) await sendSms({ to, from: sender, text: finalText });
    return { patients: claimedLabels, sent: true };
  } catch (err) {
    await sql`DELETE FROM reminder_log WHERE id = ANY(${claimedIds}::uuid[])`;
    const message = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
    console.error("Follow-up SMS failed:", message);
    return { patients: claimedLabels, sent: false, error: message };
  }
}
