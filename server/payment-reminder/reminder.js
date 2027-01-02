"use strict";
// 매일 한 번 실행: 다음 날 수업이 있는 학생 중 결제 안 한 학생을 "수업 전날 정한 시각"(기본 19:00)으로
// smsQueue 에 예약. 실제 발송은 지금처럼 sms-relay 가 1분마다 대기열을 보고 처리함.
// - 원마다 결제 매니저 설정의 autoReminder.enabled 가 켜져 있고 문자 계정(smsSettings)이 있을 때만
// - 문서 id 는 결제 매니저 화면과 같은 "auto|원|주차|학생" → 이미 있으면 만들지 않음(create)
// - 이미 결제 체크된 학생(지난 주에 같은 회차를 결제 체크한 학생 포함)은 예약하지 않고, 대기 중인 예약이 있으면 취소
// - 보낼 시각이 이미 지났으면 예약하지 않음
const core = require("./core");

const CANCEL_PAID = () => ({ status: "cancelled", cancelReason: "paid", cancelledAt: Date.now(), cancelledBy: "server" });

function isAlreadyExists(e) {
  return !!e && (e.code === 6 || e.code === "already-exists" || /ALREADY_EXISTS|already exists/i.test(String(e.message || "")));
}

function classOff(date, cal) {
  if (!cal) return false;
  if (core.isBlocked(date, cal)) return true;
  if (date.getDay() === 0) {
    const sat = core.fmt(core.addDays(date, -1));
    if ((cal.holidays || []).some(h => h.date === sat)) return true;
  }
  return false;
}

// 지난 주에 이미 결제 체크된 같은 회차(이름·반·종료일이 같은 id)는 이번 주에도 결제한 것으로 봄.
// 결제 후 명단 엑셀을 아직 다시 올리지 않아 종료일이 그대로면 이번 주 명단에 '미결제'로 다시 들어오기 때문.
// 종료일이 있는 주부터 지난주까지의 주차 문서를 확인 (최대 12주)
async function paidInEarlierWeeks(db, center, students, nextSaturday) {
  const weeks = new Set();
  for (const s of students) {
    const end = core.toDate(s.endDateISO);
    if (!end) continue;
    let w = core.nextWeekRange(end).nextSaturday;
    for (let i = 0; i < 12 && w.getTime() < nextSaturday.getTime(); i++, w = core.addDays(w, 7)) weeks.add(core.fmt(w));
  }
  const paid = new Set();
  for (const wk of weeks) {
    const snap = await db.doc(`centers/${center}/weeks/${wk}`).get();
    const cl = ((snap.exists && snap.data()) || {}).checklist || {};
    for (const [id, c] of Object.entries(cl)) if (c && c.paid) paid.add(id);
  }
  return paid;
}

function parseYmd(v) {
  const [y, m, d] = String(v).split("-").map(Number);
  return new Date(y, m - 1, d);
}

async function runForCenter({ db, center, now, classDate, dryRun, cleanupOnly = false }) {
  const out = { center, classDate: core.fmt(classDate), created: [], alreadyScheduled: 0, paid: 0, cancelled: 0, noPhone: 0, note: "" };
  const configSnap = await db.doc(`centers/${center}/data/config`).get();
  const config = (configSnap.exists && configSnap.data()) || {};
  const ar = { enabled: false, time: "19:00", title: "", template: "", testMode: false, ...(config.autoReminder || {}) };
  const sms = config.smsSettings || {};
  if (!ar.enabled) { out.note = "자동 예약 꺼짐"; return out; }
  if (!(sms.apiKey && sms.userId && sms.senderNumber)) { out.note = "문자 발송 설정 없음"; return out; }

  const letter = core.DAY_LETTERS[classDate.getDay()];
  const { nextSaturday } = core.nextWeekRange(classDate);
  const wk = core.fmt(nextSaturday);
  const sendAt = new Date(`${core.fmt(core.addDays(classDate, -1))}T${core.reminderTime(ar)}:00+09:00`);
  out.week = wk;
  out.day = letter;
  out.sendAt = sendAt.toISOString();
  if (sendAt.getTime() <= now.getTime() + 60 * 1000) { out.note = "보낼 시각이 이미 지남"; return out; }
  // 수업일이 공휴일·방학(학사달력)이면 그 수업은 없으므로 안내 문자를 보내지 않음.
  // 토요일이 공휴일이면 그 다음 일요일도 쉼 (결제 매니저 화면과 같은 규칙)
  // 쉬는 날이면 새로 만들지 않고, 이미 대기 중인 예약(예: 예전 화면이 미리 만든 것)은 취소
  const off = classOff(classDate, config.calendar);

  const [rosterSnap, weekSnap] = await Promise.all([
    db.doc(`centers/${center}/data/roster`).get(),
    db.doc(`centers/${center}/weeks/${wk}`).get(),
  ]);
  const rows = (rosterSnap.exists && rosterSnap.data().rows) || [];
  const checklist = ((weekSnap.exists && weekSnap.data()) || {}).checklist || {};
  const ctx = {
    calendar: config.calendar || { holidays: [], vacations: [] },
    tuitionSettings: { ...core.DEFAULT_TUITION_SETTINGS, ...(config.tuitionSettings || {}) },
    checklist,
    autoReminder: ar,
  };
  const students = core.studentsForWeek(rows, nextSaturday, ctx.calendar).filter(s => s.day === letter);
  const earlierPaid = await paidInEarlierWeeks(db, center, students, nextSaturday);

  if (off) {
    out.note = "수업일이 쉬는 날(공휴일·방학)이라 보내지 않음";
    for (const s of students) {
      const ref = db.collection("smsQueue").doc(core.autoReminderId(center, wk, s.id));
      if (dryRun) { const x = await ref.get(); if (x.exists && x.data().status === "pending") out.cancelled++; continue; }
      const did = await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data().status !== "pending") return false;
        tx.update(ref, { status: "cancelled", cancelReason: "holiday", cancelledAt: Date.now(), cancelledBy: "server" });
        return true;
      });
      if (did) out.cancelled++;
    }
    return out;
  }

  for (const s of students) {
    const id = core.autoReminderId(center, wk, s.id);
    const ref = db.collection("smsQueue").doc(id);
    const c = checklist[s.id] || {};
    if (c.paid || earlierPaid.has(s.id)) {
      out.paid++;
      if (!dryRun) {
        const did = await db.runTransaction(async tx => {
          const snap = await tx.get(ref);
          if (!snap.exists || snap.data().status !== "pending") return false;
          tx.update(ref, CANCEL_PAID());
          return true;
        });
        if (did) out.cancelled++;
      }
      continue;
    }
    // 저녁 점검(cleanupOnly)은 취소만 하고 새로 예약하지 않음
    if (cleanupOnly) continue;
    const phone = String(s.phone || "").replace(/[^0-9]/g, "");
    if (!phone) { out.noPhone++; continue; }
    const { message, subject } = core.reminderContent(s, ctx);
    const data = {
      center, status: "pending", testMode: !!ar.testMode, scheduleAt: sendAt.toISOString(),
      createdAt: Date.now(), createdBy: "server", recipients: [{ phone, name: s.name, message, subject }],
      auto: true, autoKey: core.autoReminderKey(center, wk), week: wk, studentId: s.id,
    };
    if (dryRun) {
      const existing = await ref.get();
      if (existing.exists) out.alreadyScheduled++;
      else out.created.push({ name: s.name, phone, scheduleAt: data.scheduleAt });
      continue;
    }
    try {
      await ref.create(data);
      out.created.push({ name: s.name, phone, scheduleAt: data.scheduleAt });
    } catch (e) {
      if (isAlreadyExists(e)) out.alreadyScheduled++;
      else throw e;
    }
  }
  return out;
}

// now: 지금 시각, targetDate: "YYYY-MM-DD" 로 수업 날짜를 직접 지정(시험용, 없으면 내일)
async function runReminders({ db, now = new Date(), targetDate = null, dryRun = false, onlyCenter = null, cleanupOnly = false }) {
  const classDate = targetDate ? parseYmd(targetDate) : core.addDays(core.startOfDay(now), 1);
  const refs = await db.collection("centers").listDocuments();
  const centers = refs.map(r => r.id).filter(c => !onlyCenter || c === onlyCenter).sort();
  const results = [];
  for (const center of centers) {
    let r;
    try {
      r = await runForCenter({ db, center, now, classDate, dryRun, cleanupOnly });
    } catch (e) {
      r = { center, classDate: core.fmt(classDate), error: String((e && e.message) || e) };
    }
    results.push(r);
    // 결제 매니저 설정 창에 마지막 실행 결과를 보여 주기 위한 기록 (시험 실행은 남기지 않음)
    if (!dryRun && !cleanupOnly && !(r.note === "자동 예약 꺼짐")) {
      const summary = {
        lastRunAt: now.getTime(), classDate: r.classDate, day: r.day || "", note: r.note || "", error: r.error || "",
        created: (r.created || []).length, alreadyScheduled: r.alreadyScheduled || 0, paid: r.paid || 0,
        cancelled: r.cancelled || 0, noPhone: r.noPhone || 0,
      };
      try { await db.doc(`centers/${center}/data/config`).set({ autoReminderServer: summary }, { merge: true }); } catch (e) {}
    }
  }
  return { ok: results.every(r => !r.error), dryRun, now: now.toISOString(), classDate: core.fmt(classDate), results };
}

module.exports = { runReminders, runForCenter };
