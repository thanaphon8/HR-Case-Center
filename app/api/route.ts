// หลังบ้านเวอร์ชันทดลองในเครื่อง
// ข้อมูลอยู่ในโฟลเดอร์ .data แทน Google Sheets / Drive การล็อกอิน HR และเมลเป็นแบบจำลอง
// ตอนเชื่อม Google จริง ให้เปลี่ยนเฉพาะส่วน "ที่เก็บข้อมูล" "เมล" และ "เข้าสู่ระบบ HR"
import { randomBytes, randomInt } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { NextRequest } from "next/server";

type Status =
  | "REVIEW" // ขั้น 2 รอ HR ตรวจ
  | "APPROVAL" // ขั้น 3 รอ HR อนุมัติ
  | "REPLY" // ขั้น 4 รอหัวหน้าส่งใบสอบสวน
  | "FINAL" // ขั้น 5 รอ HR ตรวจเอกสาร
  | "DONE"
  | "FIX" // ขั้น 1 รอหัวหน้าแก้ข้อมูล
  | "REJECTED"
  | "CANCELLED";

type StoredFile = { key: string; name: string; size: number; at: string };
type Case = {
  id: string;
  code: string;
  status: Status;
  endedStep: number | null; // ขั้นที่ถูกปฏิเสธหรือยกเลิก
  name: string;
  email: string;
  employee: string;
  dept: string;
  categories: string[]; // ตอนนี้มี 1 รายการ เก็บเป็นรายการเผื่อเลือกหลายประเภท
  categoryOther: string;
  detail: string;
  refId: string | null;
  complaintFiles: StoredFile[];
  replyFiles: StoredFile[];
  formKey: string | null; // ใบสอบสวนเวอร์ชันที่ใช้ตอนอนุมัติ
  notice: { kind: string; reason: string; at: string } | null;
  stepDates: Record<string, string>;
  requestIds: string[]; // กันส่งซ้ำ
  createdAt: string;
  updatedAt: string;
};
type History = { at: string; id: string; by: string; action: string; reason: string };
type FormKind = "complaint" | "investigation";
type Db = {
  cases: Case[];
  history: History[];
  categories: string[];
  settings: {
    hrEmails: string[];
    notifyEmail: string;
    forms: Record<FormKind, { key: string; sample: boolean; at: string }>;
  };
  outbox: { at: string; to: string; subject: string; body: string }[];
};

class UserError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly field?: string,
  ) {
    super(message);
  }
}

const MAX_FILE = 10 * 1024 * 1024;
const FORM_NAMES: Record<FormKind, string> = { complaint: "ใบร้องเรียน", investigation: "ใบสอบสวน" };
const REJECT_REASONS = ["ไม่เข้าข่าย", "หลักฐานไม่พอ", "เคสซ้ำ", "อื่นๆ"];
const now = () => new Date().toISOString();

/* ---------- ที่เก็บข้อมูล ---------- */

const DATA = path.join(/* turbopackIgnore: true */ process.cwd(), ".data");
const SAMPLES = path.join(/* turbopackIgnore: true */ process.cwd(), "samples");
const DB_FILE = path.join(DATA, "db.json");

// เก็บไว้ที่ globalThis เพื่อไม่ให้หายเมื่อโค้ดโหลดใหม่ระหว่างพัฒนา
const mem = globalThis as unknown as {
  hrcc?: {
    queue: Promise<unknown>;
    sessions: Map<string, { email: string; expires: number }>;
    misses: Map<string, { count: number; until: number }>;
  };
};
const shared = (mem.hrcc ??= { queue: Promise.resolve(), sessions: new Map(), misses: new Map() });

async function putFile(key: string, bytes: Uint8Array) {
  const target = path.join(DATA, "files", key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

async function readDb(): Promise<Db> {
  let raw: string;
  try {
    raw = await readFile(DB_FILE, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return createDb();
  }
  return JSON.parse(raw) as Db;
}

async function saveDb(db: Db) {
  await writeFile(DB_FILE + ".tmp", JSON.stringify(db, null, 2));
  await rename(DB_FILE + ".tmp", DB_FILE);
}

async function createDb(): Promise<Db> {
  for (const kind of ["complaint", "investigation"] as const) {
    await putFile(`forms/${kind}_sample.pdf`, await readFile(path.join(SAMPLES, `${kind}.pdf`)));
  }
  const at = now();
  const db: Db = {
    cases: [],
    history: [],
    categories: [
      "วาจา",
      "การกระทำ / ทำร้ายร่างกาย",
      "ทรัพย์สิน",
      "ทุจริต",
      "เวลาทำงาน",
      "ขัดคำสั่งหรือฝ่าฝืนระเบียบบริษัท",
      "ประมาทเลินเล่อ",
      "การคุกคามหรือล่วงละเมิดทางเพศ",
      "สารเสพติด แอลกอฮอล์ หรือการพนัน",
      "เปิดเผยความลับหรือข้อมูลส่วนบุคคล",
      "ความปลอดภัยในการทำงาน",
      "อื่นๆ",
    ],
    settings: {
      hrEmails: ["hr1@example.com", "hr2@example.com"],
      notifyEmail: "hr1@example.com",
      forms: {
        complaint: { key: "forms/complaint_sample.pdf", sample: true, at },
        investigation: { key: "forms/investigation_sample.pdf", sample: true, at },
      },
    },
    outbox: [],
  };
  await saveDb(db);
  return db;
}

// ทำทีละคำสั่ง และอ่านข้อมูลล่าสุดก่อนเสมอ กันข้อมูลทับกัน
function withDb<T>(fn: (db: Db) => Promise<T> | T, write = true): Promise<T> {
  const run = shared.queue.then(async () => {
    const db = await readDb();
    const result = await fn(db);
    if (write) await saveDb(db);
    return result;
  });
  shared.queue = run.catch(() => {});
  return run;
}

/* ---------- เมล (จำลอง) ---------- */

function mail(db: Db, to: string, subject: string, body: string) {
  db.outbox.unshift({ at: now(), to, subject: `[HR Case Center] ${subject}`, body });
  db.outbox.length = Math.min(db.outbox.length, 100);
}
const mailCode = (db: Db, c: Case, intro: string) =>
  mail(db, c.email, `เลขเคสของคุณ (${c.id})`, `${intro}\nเลขเคส: ${c.code}\nกรอกเลขนี้ในหน้าแรกเพื่อติดตามสถานะ และอย่าส่งต่อให้ผู้อื่น`);
const mailBoss = (db: Db, c: Case, text: string) =>
  mail(db, c.email, `เคส ${c.id}: ${text}`, `${text}\nกรุณาเข้าไปดูรายละเอียดในระบบด้วยเลขเคสของคุณ`);
const mailHr = (db: Db, c: Case) =>
  mail(db, db.settings.notifyEmail, `มีเคสรอตรวจ ${c.id}`, `เคส ${c.id} รอ HR ดำเนินการ`);

/* ---------- เข้าสู่ระบบ HR (จำลอง) ---------- */

const COOKIE = "hrcc_session";

function requireHr(req: NextRequest, db: Db): string {
  const token = req.cookies.get(COOKIE)?.value ?? "";
  const session = shared.sessions.get(token);
  if (!session || session.expires < Date.now() || !db.settings.hrEmails.includes(session.email)) {
    throw new UserError("กรุณาเข้าสู่ระบบ HR", 401);
  }
  return session.email;
}

/* ---------- ตรวจข้อมูล ---------- */

type Body = Record<string, unknown> & { file?: unknown };

function text(body: Body, field: string, label: string, max: number, required = true): string {
  const value = typeof body[field] === "string" ? (body[field] as string).trim() : "";
  if (required && !value) throw new UserError(`กรุณากรอก${label}`, 400, field);
  if (value.length > max) throw new UserError(`${label}ยาวเกิน ${max.toLocaleString()} ตัวอักษร`, 400, field);
  return value;
}

function emailOf(body: Body): string {
  const email = text(body, "email", "อีเมล", 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("รูปแบบอีเมลไม่ถูกต้อง", 400, "email");
  return email;
}

async function pdfOf(body: Body): Promise<{ name: string; bytes: Uint8Array } | null> {
  const file = body.file;
  if (!(file instanceof File) || file.size === 0) return null;
  if (file.size > MAX_FILE) throw new UserError("ไฟล์ใหญ่เกิน 10 MB", 400, "file");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") {
    throw new UserError("รับเฉพาะไฟล์ PDF", 400, "file");
  }
  return { name: file.name.slice(0, 150), bytes };
}

function complaintFields(db: Db, body: Body) {
  const category = text(body, "category", "ประเภทความผิด", 200);
  if (!db.categories.includes(category)) throw new UserError("กรุณาเลือกประเภทความผิด", 400, "category");
  return {
    employee: text(body, "employee", "ชื่อหรือรหัสพนักงาน", 200),
    dept: text(body, "dept", "แผนก", 200),
    categories: [category],
    categoryOther: category === "อื่นๆ" ? text(body, "categoryOther", "ประเภทความผิดอื่นๆ", 200) : "",
    detail: text(body, "detail", "รายละเอียด", 5000),
  };
}

/* ---------- เลขเคส ---------- */

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // ไม่มี 0 O 1 I L
function newCode(db: Db): string {
  for (;;) {
    const code = "HR-" + Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
    if (!db.cases.some((c) => c.code === code)) return code;
  }
}

function normalizeCode(input: unknown): string {
  let s = String(input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length === 10 && s.startsWith("HR")) s = s.slice(2);
  return "HR-" + s;
}

function findByCode(req: NextRequest, db: Db, input: unknown, field = "code"): Case {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
  const keys: [string, number][] = [[`ip:${ip}`, 10], ["all", 200]];
  const t = Date.now();
  for (const [key, limit] of keys) {
    const m = shared.misses.get(key);
    if (m && m.until > t && m.count >= limit) {
      throw new UserError("กรอกเลขเคสผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่", 429, field);
    }
  }
  const code = normalizeCode(input);
  const found = db.cases.find((c) => c.code === code);
  if (found) return found;
  if (shared.misses.size > 5000) shared.misses.clear();
  for (const [key] of keys) {
    const m = shared.misses.get(key);
    shared.misses.set(key, m && m.until > t ? { ...m, count: m.count + 1 } : { count: 1, until: t + 15 * 60_000 });
  }
  throw new UserError("ไม่พบเลขเคสนี้ กรุณาตรวจสอบอีกครั้ง", 404, field);
}

function findById(db: Db, id: unknown): Case {
  const found = db.cases.find((c) => c.id === id);
  if (!found) throw new UserError("ไม่พบเคสนี้", 404);
  return found;
}

/* ---------- ช่วยแก้เคส ---------- */

function log(db: Db, c: Case, by: string, action: string, reason = "") {
  c.updatedAt = now();
  db.history.push({ at: c.updatedAt, id: c.id, by, action, reason });
}

async function addFile(c: Case, list: "complaintFiles" | "replyFiles", pdf: { name: string; bytes: Uint8Array }) {
  const base = list === "complaintFiles" ? "คำร้อง" : "ใบสอบสวน";
  const key = `cases/${c.id}/${base}_v${c[list].length + 1}.pdf`;
  await putFile(key, pdf.bytes);
  c[list].push({ key, name: pdf.name, size: pdf.bytes.length, at: now() });
}

function expect(c: Case, ...allowed: Status[]) {
  if (!allowed.includes(c.status)) {
    throw new UserError("สถานะเคสเปลี่ยนไปแล้ว กรุณาโหลดหน้าใหม่", 409);
  }
}

const files = (list: StoredFile[]) => list.map(({ name, size, at }, i) => ({ v: i + 1, name, size, at }));

function publicCase(c: Case) {
  const { id, code, status, endedStep, name, employee, dept, categories, categoryOther, detail, notice, stepDates } = c;
  return {
    id, code, status, endedStep, name, employee, dept, categories, categoryOther, detail, notice, stepDates,
    complaintFile: files(c.complaintFiles).at(-1) ?? null,
    replyFile: files(c.replyFiles).at(-1) ?? null,
  };
}

function hrCase(db: Db, c: Case) {
  return {
    ...publicCase(c),
    code: undefined, // HR ไม่ต้องเห็นเลขเคส กดส่งซ้ำให้หัวหน้าได้
    email: c.email,
    refId: c.refId,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    complaintFiles: files(c.complaintFiles),
    replyFiles: files(c.replyFiles),
    history: db.history.filter((h) => h.id === c.id).reverse(),
  };
}

const hrState = (db: Db, email: string) => ({
  email,
  cases: db.cases.map((c) => hrCase(db, c)).reverse(),
  forms: (["complaint", "investigation"] as const).map((kind) => ({
    kind,
    name: FORM_NAMES[kind],
    sample: db.settings.forms[kind].sample,
    at: db.settings.forms[kind].at,
  })),
  outbox: db.outbox,
  rejectReasons: REJECT_REASONS,
});

/* ---------- คำสั่งของหัวหน้า ---------- */

function requestIdOf(body: Body): string {
  const id = String(body.requestId ?? "");
  if (!/^[a-f0-9]{32}$/.test(id)) throw new UserError("คำขอไม่ถูกต้อง กรุณาโหลดหน้าใหม่");
  return id;
}

async function submit(req: NextRequest, body: Body) {
  const requestId = requestIdOf(body);
  const pdf = await pdfOf(body);
  return withDb(async (db) => {
    const same = db.cases.find((c) => c.requestIds[0] === requestId);
    if (same) return { id: same.id, code: same.code };

    const name = text(body, "name", "ชื่อหัวหน้า", 200);
    const email = emailOf(body);
    const fields = complaintFields(db, body);
    if (!pdf) throw new UserError("กรุณาแนบไฟล์ PDF", 400, "file");
    const refId = text(body, "refCode", "เลขเคสเดิม", 30, false) ? findByCode(req, db, body.refCode, "refCode").id : null;

    const at = now();
    const year = new Intl.DateTimeFormat("en", { timeZone: "Asia/Bangkok", year: "numeric" }).format(new Date());
    const last = Math.max(0, ...db.cases.filter((c) => c.id.startsWith(year + "-")).map((c) => Number(c.id.slice(5))));
    const c: Case = {
      id: `${year}-${String(last + 1).padStart(4, "0")}`,
      code: newCode(db),
      status: "REVIEW",
      endedStep: null,
      name, email, ...fields, refId,
      complaintFiles: [],
      replyFiles: [],
      formKey: null,
      notice: null,
      stepDates: { 1: at },
      requestIds: [requestId],
      createdAt: at,
      updatedAt: at,
    };
    await addFile(c, "complaintFiles", pdf);
    db.cases.push(c);
    log(db, c, `หัวหน้า: ${c.name}`, "ยื่นคำร้อง");
    mailCode(db, c, "ระบบได้รับคำร้องของคุณแล้ว");
    mailHr(db, c);
    return { id: c.id, code: c.code };
  });
}

async function resubmit(req: NextRequest, body: Body) {
  const requestId = requestIdOf(body);
  const pdf = await pdfOf(body);
  return withDb(async (db) => {
    const c = findByCode(req, db, body.code);
    if (c.requestIds.includes(requestId)) return publicCase(c);
    expect(c, "FIX");
    Object.assign(c, complaintFields(db, body));
    if (pdf) await addFile(c, "complaintFiles", pdf);
    c.status = "REVIEW";
    c.notice = null;
    c.stepDates = { 1: now() };
    c.requestIds.push(requestId);
    log(db, c, `หัวหน้า: ${c.name}`, "ส่งข้อมูลที่แก้ไขแล้ว");
    mailHr(db, c);
    return publicCase(c);
  });
}

async function reply(req: NextRequest, body: Body) {
  const requestId = requestIdOf(body);
  const pdf = await pdfOf(body);
  return withDb(async (db) => {
    const c = findByCode(req, db, body.code);
    if (c.requestIds.includes(requestId)) return publicCase(c);
    expect(c, "REPLY");
    if (!pdf) throw new UserError("กรุณาแนบไฟล์ PDF", 400, "file");
    await addFile(c, "replyFiles", pdf);
    c.status = "FINAL";
    c.notice = null;
    c.stepDates[4] = now();
    c.requestIds.push(requestId);
    log(db, c, `หัวหน้า: ${c.name}`, "ส่งใบสอบสวนกลับ");
    mailHr(db, c);
    return publicCase(c);
  });
}

/* ---------- คำสั่งของ HR ---------- */

function hrAction(req: NextRequest, body: Body) {
  return withDb((db) => {
    const by = requireHr(req, db);
    const c = findById(db, body.id);
    const reason = () => text(body, "reason", "เหตุผล", 2000);
    const at = now();

    switch (body.do) {
      case "pass":
        expect(c, "REVIEW");
        c.status = "APPROVAL";
        c.stepDates[2] = at;
        log(db, c, by, "ผ่านการตรวจสอบ");
        break;
      case "approve":
        expect(c, "APPROVAL");
        c.status = "REPLY";
        c.stepDates[3] = at;
        c.formKey = db.settings.forms.investigation.key;
        log(db, c, by, "อนุมัติออกใบสอบสวน");
        mailBoss(db, c, "ดาวน์โหลดแบบฟอร์มใบสอบสวนได้แล้ว");
        break;
      case "askInfo": {
        expect(c, "REVIEW", "APPROVAL");
        const r = reason();
        c.status = "FIX";
        c.notice = { kind: "HR ขอข้อมูลเพิ่ม", reason: r, at };
        c.stepDates = { 1: c.stepDates[1] };
        log(db, c, by, "ขอข้อมูลเพิ่ม", r);
        mailBoss(db, c, "มีเรื่องที่ต้องดำเนินการ");
        break;
      }
      case "reject": {
        expect(c, "REVIEW", "APPROVAL");
        const type = String(body.reasonType ?? "");
        if (!REJECT_REASONS.includes(type)) throw new UserError("กรุณาเลือกเหตุผลที่ปฏิเสธ", 400, "reasonType");
        const r = `${type}: ${reason()}`;
        c.endedStep = c.status === "REVIEW" ? 2 : 3;
        c.status = "REJECTED";
        c.notice = { kind: "ปฏิเสธ", reason: r, at };
        log(db, c, by, "ปฏิเสธ", r);
        mailBoss(db, c, "สถานะเคสเปลี่ยน");
        break;
      }
      case "reopen": {
        expect(c, "REJECTED");
        const r = reason();
        c.status = c.endedStep === 2 ? "REVIEW" : "APPROVAL";
        c.endedStep = null;
        c.notice = null;
        log(db, c, by, "เปิดเคสกลับ", r);
        mailBoss(db, c, "สถานะเคสเปลี่ยน");
        break;
      }
      case "askFix": {
        expect(c, "FINAL");
        const r = reason();
        c.status = "REPLY";
        delete c.stepDates[4];
        c.notice = { kind: "HR ขอแก้ไขเอกสาร", reason: r, at };
        log(db, c, by, "ขอแก้ไขเอกสาร", r);
        mailBoss(db, c, "มีเรื่องที่ต้องดำเนินการ");
        break;
      }
      case "close":
        expect(c, "FINAL");
        c.status = "DONE";
        c.stepDates[5] = at;
        log(db, c, by, "ปิดเคส");
        mailBoss(db, c, "สถานะเคสเปลี่ยน");
        break;
      case "cancel": {
        expect(c, "FIX", "REPLY");
        const r = reason();
        c.endedStep = c.status === "FIX" ? 1 : 4;
        c.status = "CANCELLED";
        c.notice = { kind: "ยกเลิก", reason: r, at };
        log(db, c, by, "ยกเลิกเคส", r);
        mailBoss(db, c, "สถานะเคสเปลี่ยน");
        break;
      }
      case "resend":
        log(db, c, by, "ส่งเลขเคสอีกครั้ง", reason());
        mailCode(db, c, "HR ส่งเลขเคสให้คุณอีกครั้ง");
        break;
      case "newCode": {
        const r = reason();
        c.code = newCode(db);
        log(db, c, by, "ออกเลขใหม่", r);
        mailCode(db, c, "HR ออกเลขเคสใหม่ให้คุณ เลขเดิมใช้ไม่ได้แล้ว");
        break;
      }
      case "owner": {
        const name = text(body, "name", "ชื่อหัวหน้า", 200);
        const email = emailOf(body);
        const r = reason();
        const renew = body.renew === true;
        const before = `${c.name} <${c.email}>`;
        c.name = name;
        c.email = email;
        if (renew) c.code = newCode(db);
        log(db, c, by, `แก้ผู้ดูแลเคส${renew ? "และออกเลขใหม่" : ""}`, `${r} (เดิม ${before})`);
        mailCode(db, c, "HR บันทึกให้คุณเป็นผู้ดูแลเคสนี้");
        break;
      }
      default:
        throw new UserError("ไม่รู้จักคำสั่งนี้");
    }
    return hrState(db, by);
  });
}

async function hrUploadForm(req: NextRequest, body: Body) {
  const pdf = await pdfOf(body);
  return withDb(async (db) => {
    const by = requireHr(req, db);
    const kind = body.kind;
    if (kind !== "complaint" && kind !== "investigation") throw new UserError("ไม่รู้จักแบบฟอร์มนี้");
    if (!pdf) throw new UserError("กรุณาเลือกไฟล์ PDF", 400, "file");
    const key = `forms/${kind}_${Date.now()}.pdf`; // เก็บไฟล์เก่าไว้ให้เคสที่อนุมัติไปแล้ว
    await putFile(key, pdf.bytes);
    db.settings.forms[kind] = { key, sample: false, at: now() };
    db.history.push({ at: now(), id: "-", by, action: `เปลี่ยนแบบฟอร์ม${FORM_NAMES[kind]}`, reason: "" });
    return hrState(db, by);
  });
}

/* ---------- ส่งไฟล์ ---------- */

async function sendPdf(key: string, filename: string, download = false) {
  const bytes = await readFile(path.join(DATA, "files", key));
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* ---------- รับคำขอ ---------- */

const json = (data: unknown, init?: ResponseInit) =>
  Response.json(data, { ...init, headers: { "Cache-Control": "no-store", ...init?.headers } });

async function guard(fn: () => Promise<Response>): Promise<Response> {
  // กันเผลอเปิดใช้จริงทั้งที่ล็อกอินยังเป็นแบบจำลอง
  if (process.env.NODE_ENV === "production" && process.env.HRCC_DEMO !== "1") {
    return json({ error: "เวอร์ชันนี้ใช้ทดลองในเครื่องเท่านั้น" }, { status: 503 });
  }
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message, field: e.field }, { status: e.status });
    console.error(e);
    return json({ error: "ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง" }, { status: 500 });
  }
}

// GET /api = รายการประเภทความผิด, GET /api?form=complaint = ใบร้องเรียนเปล่า
export async function GET(req: NextRequest) {
  const form = req.nextUrl.searchParams.get("form");
  return guard(async () => {
    if (form === "complaint") {
      const key = await withDb((db) => db.settings.forms.complaint.key, false);
      return sendPdf(key, "ใบร้องเรียน.pdf", true);
    }
    return json({ categories: await withDb((db) => db.categories, false) });
  });
}

export async function POST(req: NextRequest) {
  return guard(async () => {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_FILE + 1024 * 1024) {
      throw new UserError("ไฟล์ใหญ่เกิน 10 MB", 413, "file");
    }
    let body: Body;
    try {
      body = req.headers.get("content-type")?.startsWith("multipart/form-data")
        ? Object.fromEntries(await req.formData())
        : await req.json();
    } catch {
      throw new UserError("อ่านข้อมูลที่ส่งมาไม่ได้ กรุณาลองใหม่");
    }

    switch (body.action) {
      case "submit":
        return json(await submit(req, body));
      case "resubmit":
        return json(await resubmit(req, body));
      case "reply":
        return json(await reply(req, body));
      case "track":
        return json(await withDb((db) => publicCase(findByCode(req, db, body.code)), false));
      case "file": {
        const { key, name } = await withDb((db) => {
          const c = findByCode(req, db, body.code);
          if (body.kind === "form") {
            // ใบสอบสวนดาวน์โหลดได้หลังอนุมัติเท่านั้น
            if (!c.formKey || !c.stepDates[3]) throw new UserError("ยังดาวน์โหลดแบบฟอร์มไม่ได้", 403);
            return { key: c.formKey, name: "ใบสอบสวน.pdf" };
          }
          const f = (body.kind === "reply" ? c.replyFiles : c.complaintFiles).at(-1);
          if (!f) throw new UserError("ไม่พบไฟล์", 404);
          return f;
        }, false);
        return sendPdf(key, name);
      }

      case "hrLogin": {
        const email = String(body.email ?? "");
        const state = await withDb((db) => {
          if (!db.settings.hrEmails.includes(email)) throw new UserError("อีเมลนี้ไม่มีสิทธิ์เข้าหน้า HR", 403);
          return hrState(db, email);
        }, false);
        const token = randomBytes(32).toString("hex");
        for (const [k, s] of shared.sessions) if (s.expires < Date.now()) shared.sessions.delete(k);
        shared.sessions.set(token, { email, expires: Date.now() + 8 * 3600_000 });
        return json(state, { headers: { "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800` } });
      }
      case "hrLogout":
        shared.sessions.delete(req.cookies.get(COOKIE)?.value ?? "");
        return json({ ok: true }, { headers: { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` } });
      case "hrDemoAccounts":
        return json({ emails: await withDb((db) => db.settings.hrEmails, false) });
      case "hrState":
        return json(await withDb((db) => hrState(db, requireHr(req, db)), false));
      case "hrAction":
        return json(await hrAction(req, body));
      case "hrUploadForm":
        return json(await hrUploadForm(req, body));
      case "hrFile": {
        const { key, name } = await withDb((db) => {
          requireHr(req, db);
          if (body.kind === "complaintForm") return { key: db.settings.forms.complaint.key, name: "ใบร้องเรียน.pdf" };
          if (body.kind === "investigationForm") return { key: db.settings.forms.investigation.key, name: "ใบสอบสวน.pdf" };
          const c = findById(db, body.id);
          const f = (body.kind === "reply" ? c.replyFiles : c.complaintFiles)[Number(body.v) - 1];
          if (!f) throw new UserError("ไม่พบไฟล์", 404);
          return f;
        }, false);
        return sendPdf(key, name);
      }
      default:
        throw new UserError("ไม่รู้จักคำสั่งนี้");
    }
  });
}
