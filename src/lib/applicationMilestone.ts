// Server-only: 참여신청 누적 10명 단위 알림. After each new 참여신청, the number of distinct applicants (by phone number,
// every 참여신청 counts — enrolled or not, 설문조사 or 면담) is checked; the first time it reaches a multiple of 10 the
// research team gets one text (same recipients as the registration alert). `application_milestones` makes each
// milestone alert at most once; a failed send releases the claim so the next application retries.
// The 10 milestone was recorded as already passed when this was introduced (16 applicants then), so nothing is sent late.

import { sql } from "./db";
import { sendSms } from "./solapi";

export const MILESTONE_STEP = 10;
export const TARGET_PARTICIPANTS = 150;

export async function applicantCount(): Promise<number> {
  const [{ n }] = await sql`
    SELECT count(DISTINCT regexp_replace(contact, '[^0-9]', '', 'g'))::int AS n
    FROM participants WHERE regexp_replace(contact, '[^0-9]', '', 'g') <> ''
  `;
  return n;
}

export async function notifyApplicationMilestone(sender: string, recipients: string[]): Promise<void> {
  const count = await applicantCount();
  const milestone = Math.floor(count / MILESTONE_STEP) * MILESTONE_STEP;
  if (milestone < MILESTONE_STEP) return;
  const claimed = await sql`
    INSERT INTO application_milestones (milestone, applicants) VALUES (${milestone}, ${count})
    ON CONFLICT (milestone) DO NOTHING RETURNING milestone
  `;
  if (claimed.length === 0) return;
  try {
    await sendSms({ to: recipients, from: sender, text: `[연구참여신청] 누적 신청자 ${milestone}명 달성 (목표 ${TARGET_PARTICIPANTS}명)` });
    await sql`UPDATE application_milestones SET sent_at = NOW() WHERE milestone = ${milestone}`;
  } catch (err) {
    await sql`DELETE FROM application_milestones WHERE milestone = ${milestone}`;
    throw err;
  }
}
