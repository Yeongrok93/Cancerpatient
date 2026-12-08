-- PRO-CTCAE survey schema (Neon Postgres)
--
-- Consolidated from the former Supabase schema.sql + migration_*.sql, matched
-- against the live Supabase tables at cutover (2026-09-27). Supabase-only
-- pieces are gone: RLS policies (anon / service_role roles don't exist here —
-- every query now runs server-side), the keep_alive heartbeat table, and the
-- find_patient_code() SECURITY DEFINER function (now a plain query in
-- src/lib/actions.ts).
--
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS participants (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  record_or_birth TEXT NOT NULL,            -- 생년월일
  contact         TEXT NOT NULL,
  research_types  TEXT,                     -- 설문조사, 면담 (comma-separated)
  consent_agreed  BOOLEAN NOT NULL DEFAULT FALSE,
  applied_at      TIMESTAMPTZ DEFAULT NOW(),
  patient_code    TEXT,                     -- assigned later by researcher
  sms_notified    BOOLEAN,                  -- registration SMS to researchers: true sent / false failed / null not attempted
  sms_error       TEXT
);

-- 연구참여시작 날짜 (added after initial schema; safe to re-run)
ALTER TABLE participants ADD COLUMN IF NOT EXISTS study_start_date DATE;

-- 비고 (관리자 메모, 예: 참여거부)
ALTER TABLE participants ADD COLUMN IF NOT EXISTS remark TEXT;

-- Per-patient survey link token (/s/<token>/<w0|pro|qlq>): 64 hex chars of randomness.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS access_token TEXT
  DEFAULT (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''));
CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_token ON participants (access_token);

CREATE INDEX IF NOT EXISTS idx_participants_applied ON participants (applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_participants_code    ON participants (patient_code);

CREATE TABLE IF NOT EXISTS survey_sessions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code        TEXT,
  survey_type         TEXT DEFAULT 'pro_ctcae' CHECK (survey_type IN ('pro_ctcae', 'qlq_c30', 'w0')),
  age                 INTEGER,
  gender              TEXT CHECK (gender IN ('male', 'female', 'other', 'prefer_not')),
  cancer_type         TEXT,
  treatment_type      TEXT,
  started_at          TIMESTAMPTZ DEFAULT NOW(),
  completed_at        TIMESTAMPTZ,
  is_complete         BOOLEAN DEFAULT FALSE,
  additional_comments TEXT,
  ip_address          TEXT
);

CREATE INDEX IF NOT EXISTS idx_survey_sessions_patient  ON survey_sessions (patient_code);
CREATE INDEX IF NOT EXISTS idx_survey_sessions_complete ON survey_sessions (is_complete);

-- PRO-CTCAE answers
CREATE TABLE IF NOT EXISTS survey_answers (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id     UUID NOT NULL REFERENCES survey_sessions(id) ON DELETE CASCADE,
  item_id        INTEGER NOT NULL,          -- 1-80
  item_term_en   TEXT NOT NULL,
  question_key   TEXT NOT NULL,             -- 'a', 'b', 'c'
  question_type  TEXT NOT NULL CHECK (question_type IN ('frequency', 'severity', 'interference', 'presence')),
  answer_value   INTEGER,                   -- 0-4 for scale questions
  answer_boolean BOOLEAN,                   -- presence questions
  created_at     TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (session_id, item_id, question_key)
);

CREATE INDEX IF NOT EXISTS idx_survey_answers_session ON survey_answers (session_id);

CREATE TABLE IF NOT EXISTS qlq_c30_answers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL REFERENCES survey_sessions(id) ON DELETE CASCADE,
  question_no  INTEGER NOT NULL CHECK (question_no BETWEEN 1 AND 30),
  answer_value INTEGER NOT NULL,
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (session_id, question_no)
);

CREATE INDEX IF NOT EXISTS idx_qlq_c30_session ON qlq_c30_answers (session_id);

-- W0 (Demographics + ECOG + IPAQ + emergency screening)
CREATE TABLE IF NOT EXISTS w0_answers (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    UUID NOT NULL REFERENCES survey_sessions(id) ON DELETE CASCADE,
  question_key  TEXT NOT NULL,
  answer_choice INTEGER,
  answer_number NUMERIC,
  answer_text   TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (session_id, question_key)
);

CREATE INDEX IF NOT EXISTS idx_w0_answers_session ON w0_answers (session_id);

-- Patient -> care team inquiry messages (floating contact button)
CREATE TABLE IF NOT EXISTS patient_messages (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  session_id   UUID REFERENCES survey_sessions(id) ON DELETE SET NULL,
  message      TEXT NOT NULL,
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  is_read      BOOLEAN DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS idx_patient_messages_code    ON patient_messages (patient_code);
CREATE INDEX IF NOT EXISTS idx_patient_messages_created ON patient_messages (created_at DESC);

-- 연구참여 확인: set by a researcher in /admin once the person has actually started
-- the study. Registering alone never counts — automated reminders only target
-- enrolled participants. Safe to re-run.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS enrolled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS enrolled_at TIMESTAMPTZ;

-- One row per automated reminder text sent (see src/lib/reminders.ts). The unique key
-- (participant, kind, cycle_date) stops a participant getting the same reminder twice;
-- cycle_date is the KST date of the completed survey the reminder follows.
CREATE TABLE IF NOT EXISTS reminder_log (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  participant_id UUID NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  cycle_date     DATE NOT NULL,
  sent_at        TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (participant_id, kind, cycle_date)
);

-- Researcher Notes (table name kept as nursing_notes): free-text notes per participant (admin dashboard), newest date first.
CREATE TABLE IF NOT EXISTS nursing_notes (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  note_date    DATE NOT NULL,
  body         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nursing_notes_patient ON nursing_notes (patient_code, note_date DESC, created_at DESC);

-- Researcher-notes summary printed on the clinic hand-out. Tied to the notes it was written from
-- by notes_hash, so the same notes always print the same summary (see src/lib/notesSummary.ts).
CREATE TABLE IF NOT EXISTS note_summaries (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code   TEXT NOT NULL,
  notes_hash     TEXT NOT NULL,
  summary        TEXT NOT NULL,
  model          TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('api', 'manual')),
  prompt_version TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (patient_code, notes_hash, prompt_version)
);

-- 성별: decides which PRO-CTCAE questions apply (menstrual/vaginal items for women, erection/
-- ejaculation for men). NULL = not recorded, every question is shown. Set at registration or in /admin.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS gender TEXT CHECK (gender IN ('female', 'male'));

-- 다음 외래 일정: asked at the end of a 증상 설문 (see src/lib/actions.ts, nextVisitDue). Date and
-- time are Korea local time. While a recorded visit is still in the future the question is not asked
-- again; once it has passed, the next 증상 설문 asks again. One row per survey session at most.
CREATE TABLE IF NOT EXISTS clinic_visits (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  session_id   UUID REFERENCES survey_sessions(id) ON DELETE SET NULL,
  visit_date   DATE NOT NULL,
  visit_time   TIME NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id)
);

CREATE INDEX IF NOT EXISTS idx_clinic_visits_patient ON clinic_visits (patient_code, visit_date DESC, visit_time DESC);

-- 마지막 표적항암제(ADC) 투여일: asked on the first screen of a 증상 설문 (see src/lib/actions.ts,
-- lastDoseDue). Once answered it is not asked again until a clinic visit recorded after the answer has
-- passed (the next 외래 is when a new dose is given). dose_date NULL = "기억나지 않거나 아직 투여받지
-- 않았어요". created_at is when the question was first answered. One row per survey session at most.
CREATE TABLE IF NOT EXISTS adc_doses (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  session_id   UUID REFERENCES survey_sessions(id) ON DELETE SET NULL,
  dose_date    DATE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (session_id)
);

CREATE INDEX IF NOT EXISTS idx_adc_doses_patient ON adc_doses (patient_code, created_at DESC);

-- Researcher Notes: kind of entry (call / missed / sms / visit / intervention / external / note).
-- Contact-type entries may have an empty body. See src/lib/noteKinds.ts.
ALTER TABLE nursing_notes ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'note';

-- 임상정보 (연구자 입력, 환자 설문에는 없음): one row per participant code.
-- ecog here is the researcher-assessed ECOG, separate from the patient-reported ECOG in the 기본정보 설문 (w0_answers).
CREATE TABLE IF NOT EXISTS clinical_info (
  patient_code      TEXT PRIMARY KEY,
  adc_drug          TEXT,
  cancer_type       TEXT,
  cancer_stage      TEXT CHECK (cancer_stage IN ('I', 'II', 'III', 'IV')),
  tx_line           INTEGER CHECK (tx_line BETWEEN 0 AND 50),
  ecog              INTEGER CHECK (ecog BETWEEN 0 AND 4),
  comorbidity_count INTEGER CHECK (comorbidity_count BETWEEN 0 AND 50),
  comorbidity_names TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 다음 외래 "아직 일정이 안 잡혔어요" saved while the 증상 설문 is still in progress, so a reload keeps the choice.
ALTER TABLE survey_sessions ADD COLUMN IF NOT EXISTS next_visit_unknown BOOLEAN NOT NULL DEFAULT FALSE;

-- Texts sent to the applicant, shown in the admin 참여신청 tab.
--  applicant_sms_*: the message scheduled 5 minutes after applying (status: scheduled / failed / skipped)
--  links_sms_*:     the personal survey-link message sent when 연구참여 확인 is ticked (status: sent / failed / skipped)
ALTER TABLE participants ADD COLUMN IF NOT EXISTS applicant_sms_status TEXT;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS applicant_sms_at TIMESTAMPTZ;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS applicant_sms_error TEXT;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS links_sms_status TEXT;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS links_sms_at TIMESTAMPTZ;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS links_sms_error TEXT;

-- One-off reminder date for a participant (e.g. a survey week skipped because symptoms were too heavy). The cron
-- sends the weekly reminder on this date instead of 7 days after the last completed survey, then clears it.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS next_reminder_on DATE;

-- 항암일 (연구자 입력): 진료용 PDF가 최근 항암 주기만 보여 주는 데 쓴다.
CREATE TABLE IF NOT EXISTS chemo_dates (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  chemo_date   DATE NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (patient_code, chemo_date)
);

-- 진료용 PDF 코멘트 (연구자 입력): printed as the last line of the summary (e.g. a survey week skipped because of symptom burden).
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS report_comment TEXT;

-- 동의서 받는 날 (연구자 입력): shown in the admin 참여신청 tab and mirrored to Google Calendar.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS consent_form_date DATE;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS consent_form_time TIME;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS consent_form_received BOOLEAN NOT NULL DEFAULT FALSE;

-- 치료 기록 (연구자 입력, EMR 보고 기재): 항암·방사선·수술·기타. kind='chemo' 날짜는 진료용 PDF의 항암일로도 쓰여요.
CREATE TABLE IF NOT EXISTS treatments (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_code TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('chemo', 'radiation', 'surgery', 'other')),
  start_date   DATE NOT NULL,
  end_date     DATE,
  detail       TEXT NOT NULL DEFAULT '',
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_treatments_patient ON treatments (patient_code, start_date);

-- 참여중단: set when a participant leaves the study. enrolled stays TRUE (they did take part); no reminders are sent.
ALTER TABLE participants ADD COLUMN IF NOT EXISTS withdrawn_on DATE;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS withdrawn_reason TEXT;

-- 성생활 확인 문항: "지난 7일 동안 성생활(성관계·자위 등)이 있었나요?" (2026-12-01 도입). Only 'yes' opens the items that
-- depend on sexual activity (SEXUAL_ACTIVITY_ITEM_IDS in src/lib/questions.ts); for 'no' / 'decline' they have no
-- rows and are shown as 해당없음, never as grade 0. NULL = survey taken before this question existed.
ALTER TABLE survey_sessions ADD COLUMN IF NOT EXISTS sexual_activity TEXT CHECK (sexual_activity IN ('yes', 'no', 'decline'));

-- 긴급 경보 (src/lib/urgentAlerts.ts): one row per 증상 설문 whose drug-specific danger signs were new or worse than in
-- the previous survey. The row is claimed before the researcher text is sent, so a survey alerts at most once.
-- sent_at NULL + sms_error = the text was not delivered to Solapi.
CREATE TABLE IF NOT EXISTS urgent_alerts (
  session_id   UUID PRIMARY KEY REFERENCES survey_sessions(id) ON DELETE CASCADE,
  patient_code TEXT NOT NULL,
  detail       TEXT NOT NULL,
  sent_at      TIMESTAMPTZ,
  sms_error    TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 아침 요약 문자 (src/lib/dailyDigest.ts): one row per weekday a summary was sent. The next summary starts at the
-- latest covered_until with sent_at set; a failed send deletes its row.
CREATE TABLE IF NOT EXISTS daily_digests (
  digest_date   DATE PRIMARY KEY,
  covered_from  TIMESTAMPTZ NOT NULL,
  covered_until TIMESTAMPTZ NOT NULL,
  text          TEXT NOT NULL,
  sent_at       TIMESTAMPTZ
);

-- 임상정보 추가 (2026-12): 이전 종양 치료력(복수 선택 + 내용), 항암치료 목적, 단독/병용요법(병용 레지멘).
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_none BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_chemo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_chemo_detail TEXT;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_surgery BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_surgery_detail TEXT;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_radiation BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_radiation_detail TEXT;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_other BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS prior_other_detail TEXT;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS tx_intent TEXT CHECK (tx_intent IN ('adjuvant','palliative','other'));
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS tx_intent_other TEXT;
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS regimen_type TEXT CHECK (regimen_type IN ('mono','combo'));
ALTER TABLE clinical_info ADD COLUMN IF NOT EXISTS combo_regimen TEXT;

-- 참여신청 누적 10명 단위 알림 (src/lib/applicationMilestone.ts): one row per milestone (10, 20, …) already alerted.
-- sent_at NULL = recorded as passed without a text (the 10 milestone, passed before the alert existed).
CREATE TABLE IF NOT EXISTS application_milestones (
  milestone  INTEGER PRIMARY KEY,
  applicants INTEGER NOT NULL,
  sent_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO application_milestones (milestone, applicants) VALUES (10, 16) ON CONFLICT DO NOTHING;

-- One-off researcher reminder shown in that visit's calendar title only (src/lib/gcal.ts). Set directly in the database.
ALTER TABLE clinic_visits ADD COLUMN IF NOT EXISTS calendar_memo TEXT;
