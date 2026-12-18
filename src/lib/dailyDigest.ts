// Server-only: 아침 요약. Part of the daily 10:00 (KST) cron run (src/lib/reminders.ts).
// One text to the researcher (URGENT_NOTIFY_TO, else FOLLOWUP_NOTIFY_TO) listing what came in since the last summary:
// completed 증상 / 삶의 질 설문 and 긴급 경보 (urgent_alerts), plus the 미제출 알림 of the same run when it goes
// to the same numbers (one text instead of two). Nothing new → no text.
// Weekdays only: Saturday and Sunday are skipped, so Monday's summary covers the weekend.
// The window starts where the last sent summary ended (`daily_digests.covered_until`); a failed send is deleted
// so the next run covers the same period again.

import { sql } from "./db";
import { sendSms } from "./solapi";
import { patientLabel } from "./patientLabel";

export type DigestResult = { sent: boolean; text?: string; skipped?: string; error?: string; withExtra?: boolean };
/** Another researcher notice to carry in the same text, if it is meant for the same numbers. */
export type DigestExtra = { text: string; to: string[] };

export const phoneList = (value: string | undefined) =>
  (value ?? "").split(",").map((n) => n.replace(/[^0-9]/g, "")).filter(Boolean);
const sameNumbers = (a: string[], b: string[]) => [...new Set(a)].sort().join() === [...new Set(b)].sort().join();

const weekday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay(); // 0 = Sunday

const md = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;

export async function runDailyDigest(today: string, dryRun: boolean, extra?: DigestExtra): Promise<DigestResult> {
  const day = weekday(today);
  if (day === 0 || day === 6) return { sent: false, skipped: "주말" };

  const [last] = await sql`SELECT max(covered_until) AS t FROM daily_digests WHERE sent_at IS NOT NULL`;
  const until = new Date();
  const from = last?.t ? new Date(last.t) : new Date(until.getTime() - (day === 1 ? 3 : 1) * 86_400_000);

  const surveys = await sql`
    SELECT s.patient_code, s.survey_type, (s.completed_at AT TIME ZONE 'Asia/Seoul')::date::text AS d,
      (SELECT p.name FROM participants p WHERE p.patient_code = s.patient_code ORDER BY p.applied_at LIMIT 1) AS name
    FROM survey_sessions s
    WHERE s.is_complete AND s.survey_type IN ('pro_ctcae', 'qlq_c30') AND s.patient_code IS NOT NULL
      AND s.completed_at > ${from.toISOString()} AND s.completed_at <= ${until.toISOString()}
    ORDER BY s.completed_at
  `;
  const urgent = await sql`
    SELECT u.patient_code, u.detail,
      (SELECT p.name FROM participants p WHERE p.patient_code = u.patient_code ORDER BY p.applied_at LIMIT 1) AS name
    FROM urgent_alerts u
    WHERE u.created_at > ${from.toISOString()} AND u.created_at <= ${until.toISOString()}
    ORDER BY u.created_at
  `;
  const to = phoneList(process.env.URGENT_NOTIFY_TO || process.env.FOLLOWUP_NOTIFY_TO);
  const carried = extra && sameNumbers(extra.to, to) ? extra.text : null;
  if (surveys.length === 0 && urgent.length === 0 && !carried) return { sent: false, skipped: "새 설문·긴급 없음" };

  // One line per patient: "001 (강소연) 증상 12/1 · 삶의 질 12/1"
  const byPatient = new Map<string, { label: string; parts: string[] }>();
  for (const s of surveys) {
    const code = String(s.patient_code);
    const entry = byPatient.get(code) ?? { label: patientLabel(code, s.name), parts: [] };
    entry.parts.push(`${s.survey_type === "qlq_c30" ? "삶의 질" : "증상"} ${md(String(s.d))}`);
    byPatient.set(code, entry);
  }
  const lines = [`[설문 요약 ${md(today)}]`];
  if (urgent.length > 0) {
    lines.push(`확인 필요 ${urgent.length}건`); // the word "긴급" gets the text caught by the phone's spam filter
    for (const u of urgent) lines.push(`- ${patientLabel(String(u.patient_code), u.name)} ${u.detail}`);
  }
  if (surveys.length > 0) {
    lines.push(`새 설문 ${surveys.length}건`);
    for (const { label, parts } of byPatient.values()) lines.push(`- ${label} ${parts.join(" · ")}`);
  }
  if (carried) lines.push("", carried);
  const text = lines.join("\n");
  const withExtra = !!carried;
  if (dryRun) return { sent: false, text, withExtra };

  const sender = (process.env.SMS_SENDER ?? "").trim();
  if (!sender || to.length === 0) return { sent: false, text, error: "SMS_SENDER / URGENT_NOTIFY_TO 미설정" };

  // Claim today's row first so two overlapping runs can't both send.
  const claimed = await sql`
    INSERT INTO daily_digests (digest_date, covered_from, covered_until, text)
    VALUES (${today}::date, ${from.toISOString()}, ${until.toISOString()}, ${text})
    ON CONFLICT (digest_date) DO NOTHING RETURNING digest_date
  `;
  if (claimed.length === 0) return { sent: false, skipped: "오늘 이미 발송함" };
  try {
    await sendSms({ to, from: sender, text });
    await sql`UPDATE daily_digests SET sent_at = NOW() WHERE digest_date = ${today}::date`;
    return { sent: true, text, withExtra };
  } catch (err) {
    await sql`DELETE FROM daily_digests WHERE digest_date = ${today}::date`;
    const message = err instanceof Error ? err.message.slice(0, 300) : "unknown error";
    console.error("Daily digest SMS failed:", message);
    return { sent: false, text, error: message };
  }
}
