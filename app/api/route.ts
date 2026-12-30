// หลังบ้านทั้งหมดของระบบ
// เมื่อตั้งค่า GOOGLE_* ใน .env.local ข้อมูลเก็บใน Google Sheets และไฟล์ PDF เก็บใน Google Drive ถ้าไม่ตั้ง ใช้โฟลเดอร์ .data
// บนเว็บจริงต้องมี GOOGLE_* ครบ และหน้า HR ต้องตั้ง HR_PASSWORD เมลยังเป็นแบบจำลอง
import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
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

const env = (name: string) => process.env[name]?.trim() ?? "";
const googleEnv = {
  clientId: env("GOOGLE_CLIENT_ID"),
  clientSecret: env("GOOGLE_CLIENT_SECRET"),
  refreshToken: env("GOOGLE_REFRESH_TOKEN"),
  sheetId: env("GOOGLE_SHEET_ID"),
};
// ใช้ Sheets เมื่อเชื่อมบัญชีครบแล้วเท่านั้น (ดู scripts/google-setup.mjs)
const google = Object.values(googleEnv).every(Boolean) ? googleEnv : null;

const ROOT = path.join(/* turbopackIgnore: true */ process.cwd(), ".data");
// แยกไฟล์ตาม Sheet เพราะรหัสเคสเริ่มนับใหม่ ไม่อย่างนั้นจะเขียนทับไฟล์ของข้อมูลทดลองเดิม
const DATA = google ? path.join(ROOT, "sheet", google.sheetId.replace(/[^\w-]/g, "")) : ROOT;
const SAMPLES = path.join(/* turbopackIgnore: true */ process.cwd(), "samples");
const DB_FILE = path.join(DATA, "db.json");
const OUTBOX_FILE = path.join(DATA, "outbox.json");

// เก็บไว้ที่ globalThis เพื่อไม่ให้หายเมื่อโค้ดโหลดใหม่ระหว่างพัฒนา
const mem = globalThis as unknown as {
  hrcc?: {
    queue: Promise<unknown>;
    misses: Map<string, { count: number; until: number }>;
  };
  hrccGoogle?: {
    token?: { value: string; expires: number };
    tabs?: { sheetId: string; ready: Promise<Record<string, number>> };
    categories?: { list: string[]; until: number };
    folders?: Map<string, string>;
  };
};
const shared = (mem.hrcc ??= { queue: Promise.resolve(), misses: new Map() });
const gmem = (mem.hrccGoogle ??= {});

async function putFile(key: string, bytes: Uint8Array) {
  const target = path.join(DATA, "files", key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

// คืนรหัสไฟล์สำหรับบันทึกในข้อมูลเคส ไฟล์ใน Drive ขึ้นต้นด้วย "drive:"
async function storePdf(folder: string, name: string, bytes: Uint8Array): Promise<string> {
  if (google) return uploadToDrive(folder, name, bytes);
  await putFile(`${folder}/${name}`, bytes);
  return `${folder}/${name}`;
}

async function loadPdf(key: string): Promise<Uint8Array<ArrayBuffer>> {
  if (key.startsWith("drive:")) return downloadFromDrive(key.slice(6));
  const sample = /^forms\/(complaint|investigation)_sample\.pdf$/.exec(key);
  if (sample) return new Uint8Array(await readFile(path.join(SAMPLES, `${sample[1]}.pdf`)));
  // ไฟล์ในเครื่อง รวมถึงเคสที่ยื่นก่อนย้ายไป Drive ซึ่งเปิดได้เฉพาะเครื่องที่ยื่น
  const base = path.join(DATA, "files");
  const target = path.join(base, key);
  if (!target.startsWith(base + path.sep)) throw new UserError("ไม่พบไฟล์", 404);
  try {
    return new Uint8Array(await readFile(target));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new UserError("ไฟล์นี้ไม่ได้อยู่ใน Google Drive จึงเปิดจากที่นี่ไม่ได้", 404);
    throw e;
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

async function writeJson(file: string, data: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file + ".tmp", JSON.stringify(data, null, 2));
  await rename(file + ".tmp", file);
}

function emptyDb(hrEmails: string[]): Db {
  const at = now();
  return {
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
      hrEmails,
      notifyEmail: hrEmails[0],
      forms: {
        complaint: { key: "forms/complaint_sample.pdf", sample: true, at },
        investigation: { key: "forms/investigation_sample.pdf", sample: true, at },
      },
    },
    outbox: [],
  };
}

async function readDb(): Promise<Db> {
  if (google) return readSheet();
  const saved = await readJson<Db>(DB_FILE);
  if (saved) return saved;
  const db = emptyDb(["hr1@example.com", "hr2@example.com"]);
  await writeJson(DB_FILE, db);
  return db;
}

async function saveDb(db: Db) {
  if (google) return saveSheet(db);
  await writeJson(DB_FILE, db);
}

// คำสั่งที่เขียนข้อมูลทำทีละรายการ และอ่านข้อมูลล่าสุดก่อนเสมอ กันข้อมูลทับกัน
function withDb<T>(fn: (db: Db) => Promise<T> | T, write = true): Promise<T> {
  if (!write && google) return readDb().then(fn); // เขียนลง Sheets ครั้งเดียวจบ จึงอ่านได้โดยไม่ต้องรอคิว
  const run = shared.queue.then(async () => {
    const db = await readDb();
    uploads = [];
    try {
      const result = await fn(db);
      if (write) await saveDb(db);
      return result;
    } catch (e) {
      if (uploads.length) await discardUploads();
      throw e;
    }
  });
  shared.queue = run.catch(() => {});
  return run;
}

async function getCategories(): Promise<string[]> {
  if (gmem.categories && gmem.categories.until > Date.now()) return gmem.categories.list;
  const list = await withDb((db) => db.categories, false);
  if (google) gmem.categories = { list, until: Date.now() + 5 * 60_000 };
  return list;
}

/* ---------- เรียก Google ---------- */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function accessToken(): Promise<string> {
  if (gmem.token && gmem.token.expires > Date.now() + 60_000) return gmem.token.value;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({
      client_id: google!.clientId,
      client_secret: google!.clientSecret,
      refresh_token: google!.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error("Google token error:", res.status, data.error);
    throw new UserError(
      data.error === "invalid_grant"
        ? "การเชื่อมบัญชี Google หมดอายุ ผู้ดูแลระบบต้องเชื่อมใหม่"
        : "เชื่อมต่อ Google ไม่ได้ กรุณาลองใหม่ภายหลัง",
      502,
    );
  }
  gmem.token = { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

type GoogleRequest = { method?: string; body?: BodyInit; headers?: Record<string, string>; timeout?: number };

// คำสั่งเขียนจะลองใหม่เฉพาะเมื่อ Google แจ้งว่ายังไม่ได้ทำ (401 หรือเกินโควตา) กันข้อมูลซ้ำ
async function googleFetch(service: "Sheets" | "Drive", url: string, req: GoogleRequest = {}): Promise<Response> {
  const read = !req.method;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      const token = await accessToken();
      res = await fetch(url, {
        method: req.method ?? "GET",
        cache: "no-store",
        signal: AbortSignal.timeout(req.timeout ?? 20_000),
        headers: { "Content-Type": "application/json", ...req.headers, Authorization: `Bearer ${token}` },
        body: req.body,
      });
    } catch (e) {
      if (e instanceof UserError) throw e;
      if (read && attempt < 3) {
        await wait(500 * 2 ** attempt);
        continue;
      }
      console.error(`Google ${service} connection error:`, e);
      throw new UserError(`เชื่อมต่อ Google ${service} ไม่ได้ กรุณาลองใหม่อีกครั้ง`, 502);
    }
    if (res.ok) return res;
    if (res.status === 401) gmem.token = undefined;
    const error = (await res.json().catch(() => null))?.error;
    const reason: string = error?.errors?.[0]?.reason ?? "";
    const limited = res.status === 429 || /rateLimitExceeded/i.test(reason);
    const retry = res.status === 401 ? attempt === 0 : limited || (read && res.status >= 500);
    if (retry && attempt < 3) {
      await wait(500 * 2 ** attempt);
      continue;
    }
    console.error(`Google ${service} error:`, res.status, reason, error?.message);
    if (reason === "storageQuotaExceeded") throw new UserError("พื้นที่ Google Drive ของ HR เต็ม กรุณาแจ้ง HR", 507);
    if (service === "Drive" && res.status === 404) throw new DriveNotFound("ไม่พบไฟล์ใน Google Drive อาจถูกลบไปแล้ว", 404);
    throw new UserError(
      !limited && (res.status === 403 || res.status === 404)
        ? `ระบบเปิด Google ${service} ไม่ได้ ผู้ดูแลระบบต้องตรวจสิทธิ์หรือรหัสไฟล์`
        : `Google ${service} ไม่ตอบสนอง กรุณาลองใหม่อีกครั้ง`,
      502,
    );
  }
}

async function callGoogle<T>(url: string, body?: unknown): Promise<T> {
  const res = await googleFetch("Sheets", url, body ? { method: "POST", body: JSON.stringify(body) } : {});
  return (await res.json()) as T;
}

/* ---------- Google Drive ---------- */

class DriveNotFound extends UserError {}

const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const FOLDER_TYPE = "application/vnd.google-apps.folder";
// ชื่อโฟลเดอร์ใน Drive ของแต่ละรหัสในระบบ
const FOLDERS: Record<string, { name: string; parent: string | null }> = {
  root: { name: "HR Case Center", parent: null },
  forms: { name: "แบบฟอร์มกลาง", parent: "root" },
  cases: { name: "เคส", parent: "root" },
};

// ไฟล์ที่เพิ่งอัปโหลดในคำสั่งปัจจุบัน (คำสั่งเขียนทำทีละรายการ)
let uploads: string[] = [];

// หาโฟลเดอร์จากป้ายกำกับของระบบ ไม่ใช่จากชื่อ HR จึงเปลี่ยนชื่อหรือย้ายโฟลเดอร์ได้
async function driveFolder(key: string): Promise<string> {
  const folders = (gmem.folders ??= new Map());
  const cacheKey = `${google!.sheetId}/${key}`;
  const cached = folders.get(cacheKey);
  if (cached) return cached;

  const appProperties = { hrcc: key, sheet: google!.sheetId };
  const q = [
    ...Object.entries(appProperties).map(([k, v]) => `appProperties has { key='${k}' and value='${v}' }`),
    `mimeType = '${FOLDER_TYPE}'`,
    "trashed = false",
  ].join(" and ");
  const found = await googleFetch("Drive", `${DRIVE_API}?${new URLSearchParams({ q, orderBy: "createdTime", pageSize: "1", fields: "files(id)" })}`);
  let id: string | undefined = (await found.json()).files[0]?.id;
  if (!id) {
    const { name, parent } = FOLDERS[key] ?? { name: key.split("/")[1], parent: "cases" };
    const parents = parent ? [await driveFolder(parent)] : undefined;
    const res = await googleFetch("Drive", `${DRIVE_API}?fields=id`, {
      method: "POST",
      body: JSON.stringify({ name, mimeType: FOLDER_TYPE, parents, appProperties }),
    });
    id = (await res.json()).id as string;
  }
  folders.set(cacheKey, id);
  return id;
}

async function uploadToDrive(folder: string, name: string, bytes: Uint8Array): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const parent = await driveFolder(folder);
      const start = await googleFetch("Drive", "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,trashed", {
        method: "POST",
        headers: { "X-Upload-Content-Type": "application/pdf", "X-Upload-Content-Length": String(bytes.length) },
        body: JSON.stringify({ name, mimeType: "application/pdf", parents: [parent] }),
      });
      const res = await googleFetch("Drive", start.headers.get("location")!, {
        method: "PUT",
        headers: { "Content-Type": "application/pdf" },
        body: new Uint8Array(bytes),
        timeout: 120_000,
      });
      const file = (await res.json()) as { id: string; trashed?: boolean };
      if (file.trashed) throw new DriveNotFound("โฟลเดอร์ใน Google Drive อยู่ในถังขยะ กรุณาแจ้ง HR", 502);
      uploads.push(file.id);
      return `drive:${file.id}`;
    } catch (e) {
      // โฟลเดอร์ที่จำไว้ถูกลบ ให้หาหรือสร้างใหม่ 1 ครั้ง
      if (!(e instanceof DriveNotFound) || attempt > 0) throw e;
      gmem.folders?.clear();
    }
  }
}

async function downloadFromDrive(id: string): Promise<Uint8Array<ArrayBuffer>> {
  const res = await googleFetch("Drive", `${DRIVE_API}/${encodeURIComponent(id)}?alt=media`, { timeout: 60_000 });
  return new Uint8Array(await res.arrayBuffer());
}

// บันทึกเคสไม่สำเร็จ ให้ย้ายไฟล์ที่ไม่มีเคสอ้างถึงลงถังขยะ ไม่ให้ไปปนกับเคสถัดไปที่ใช้รหัสเดียวกัน
async function discardUploads() {
  try {
    const saved = JSON.stringify(await readDb());
    for (const id of uploads) {
      if (saved.includes(id)) continue; // Google บันทึกแล้วแต่ตอบกลับไม่ถึง
      await googleFetch("Drive", `${DRIVE_API}/${id}`, { method: "PATCH", body: JSON.stringify({ trashed: true }) });
    }
  } catch (e) {
    console.error("Discard upload error:", e);
  }
}

/* ---------- Google Sheets ---------- */

const SHEET_API = () => `https://sheets.googleapis.com/v4/spreadsheets/${google!.sheetId}`;
const TAB = { cases: "เคส", history: "ประวัติ", categories: "ประเภทความผิด", settings: "ตั้งค่า" };
const HEADERS: Record<keyof typeof TAB, string[]> = {
  cases: [
    "รหัสเคส", "เลขเคส (ความลับ)", "สถานะ", "จบที่ขั้น", "หัวหน้า", "อีเมลหัวหน้า", "พนักงาน", "แผนก", "ประเภทความผิด",
    "ระบุอื่นๆ", "รายละเอียด", "อ้างอิงเคสเดิม", "ข้อความถึงหัวหน้า", "ยื่นเมื่อ", "อัปเดตล่าสุด", "ข้อมูลระบบ (ห้ามแก้)",
  ],
  history: ["เวลา", "รหัสเคส", "ผู้ทำ", "การกระทำ", "เหตุผล"],
  categories: ["ประเภทความผิด"],
  settings: ["รายการ", "ค่า", "แก้ไขล่าสุด", "คำอธิบาย"],
};
const STATUS_TH: Record<Status, string> = {
  REVIEW: "2 รอ HR ตรวจสอบ",
  APPROVAL: "3 รอ HR อนุมัติ",
  REPLY: "4 รอหัวหน้าส่งใบสอบสวน",
  FINAL: "5 รอ HR ตรวจเอกสาร",
  DONE: "เสร็จสิ้น",
  FIX: "1 รอหัวหน้าแก้ไข",
  REJECTED: "ปฏิเสธ",
  CANCELLED: "ยกเลิก",
};
const SET = { hr: "อีเมล HR", notify: "อีเมลรับแจ้งเตือน", complaint: "ไฟล์ใบร้องเรียน", investigation: "ไฟล์ใบสอบสวน" };
const SEPARATOR = " | "; // เผื่อเลือกหลายประเภท

// เวลาในตารางเป็นเวลาไทย อ่านง่ายและแปลงกลับได้
const toThai = (iso: string) => new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
const fromThai = (s: string) => new Date(s.replace(" ", "T") + "+07:00").toISOString();

function caseToRow(c: Case): string[] {
  const { notice, stepDates, complaintFiles, replyFiles, formKey, requestIds } = c;
  return [
    c.id, c.code, STATUS_TH[c.status], c.endedStep ? String(c.endedStep) : "", c.name, c.email, c.employee, c.dept,
    c.categories.join(SEPARATOR), c.categoryOther, c.detail, c.refId ?? "", notice ? `${notice.kind}: ${notice.reason}` : "",
    toThai(c.createdAt), toThai(c.updatedAt),
    JSON.stringify({ notice, stepDates, complaintFiles, replyFiles, formKey, requestIds }),
  ];
}

function rowToCase(row: string[], rowNumber: number): Case {
  try {
    const [id, code, statusTh, endedStep, name, email, employee, dept, categories, categoryOther, detail, refId, , createdAt, updatedAt, system] = row;
    const status = (Object.keys(STATUS_TH) as Status[]).find((k) => STATUS_TH[k] === statusTh);
    if (!status || !code) throw new Error("status or code");
    return {
      id, code, status, endedStep: endedStep ? Number(endedStep) : null, name, email, employee, dept,
      categories: categories.split(SEPARATOR), categoryOther, detail, refId: refId || null,
      ...(JSON.parse(system) as Pick<Case, "notice" | "stepDates" | "complaintFiles" | "replyFiles" | "formKey" | "requestIds">),
      createdAt: fromThai(createdAt), updatedAt: fromThai(updatedAt),
    };
  } catch (e) {
    console.error(`Bad case row ${rowNumber}:`, (e as Error).message);
    throw new UserError(`ข้อมูลในแท็บ "${TAB.cases}" แถวที่ ${rowNumber} ถูกแก้จนอ่านไม่ได้ ผู้ดูแลระบบต้องกู้คืนจากประวัติเวอร์ชันของ Google Sheets`, 500);
  }
}

const historyToRow = (h: History) => [toThai(h.at), h.id, h.by, h.action, h.reason];
// stringValue เก็บเป็นข้อความเสมอ ข้อความที่ขึ้นต้นด้วย = จึงไม่กลายเป็นสูตร
const toCells = (rows: string[][]) =>
  rows.map((row) => ({ values: row.map((v) => ({ userEnteredValue: { stringValue: v } })) }));

// ครั้งแรกสร้าง 4 แท็บ ถ้ามีบางแท็บหายไปให้หยุด ไม่สร้างทับ เพราะอาจถูกเปลี่ยนชื่อ
async function openTabs(): Promise<Record<string, number>> {
  type Meta = { sheets: { properties: { sheetId: number; title: string } }[] };
  const meta = await callGoogle<Meta>(`${SHEET_API()}?fields=sheets.properties(sheetId,title)`);
  const found = Object.fromEntries(meta.sheets.map((t) => [t.properties.title, t.properties.sheetId]));
  const missing = Object.values(TAB).filter((title) => !(title in found));
  if (missing.length === 0) return found;
  if (missing.length < 4) {
    throw new UserError(`ไม่พบแท็บ "${missing.join(", ")}" ใน Google Sheets อาจถูกลบหรือเปลี่ยนชื่อ`, 500);
  }

  const about = await callGoogle<{ user: { emailAddress: string } }>("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)");
  const seed = emptyDb([about.user.emailAddress.toLowerCase()]);
  const { forms } = seed.settings;
  const rows: Record<keyof typeof TAB, string[][]> = {
    cases: [],
    history: [],
    categories: seed.categories.map((c) => [c]),
    settings: [
      [SET.hr, seed.settings.hrEmails[0], "", "อีเมลที่เข้าหน้า HR ได้ เพิ่มแถวใหม่ชื่อเดียวกันเพื่อเพิ่มคน"],
      [SET.notify, seed.settings.notifyEmail, "", "อีเมลที่รับแจ้งเมื่อมีเคสรอตรวจ"],
      [SET.complaint, forms.complaint.key, toThai(forms.complaint.at), "ระบบแก้เอง เปลี่ยนไฟล์ได้ที่หน้า HR"],
      [SET.investigation, forms.investigation.key, toThai(forms.investigation.at), "ระบบแก้เอง เปลี่ยนไฟล์ได้ที่หน้า HR"],
    ],
  };
  const ids: Record<string, number> = {};
  const requests = (Object.keys(TAB) as (keyof typeof TAB)[]).flatMap((key, i) => {
    const sheetId = 1001 + i;
    ids[TAB[key]] = sheetId;
    const columnCount = HEADERS[key].length;
    return [
      { addSheet: { properties: { sheetId, title: TAB[key], index: i, gridProperties: { rowCount: 200, columnCount, frozenRowCount: 1 } } } },
      { updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows: toCells([HEADERS[key], ...rows[key]]), fields: "userEnteredValue" } },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
          cell: {
            userEnteredFormat: {
              backgroundColorStyle: { rgbColor: { red: 14 / 255, green: 122 / 255, blue: 75 / 255 } },
              textFormat: { bold: true, foregroundColorStyle: { rgbColor: { red: 1, green: 1, blue: 1 } } },
            },
          },
          fields: "userEnteredFormat(backgroundColorStyle,textFormat)",
        },
      },
      { updateDimensionProperties: { range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: columnCount }, properties: { pixelSize: 180 }, fields: "pixelSize" } },
      ...(key === "cases" || key === "history"
        ? [{ addProtectedRange: { protectedRange: { range: { sheetId }, warningOnly: true, description: "แก้ผ่านหน้า HR เท่านั้น" } } }]
        : []),
    ];
  });
  // แท็บว่างที่ scripts/google-setup.mjs สร้างไว้
  if ("เริ่มต้น" in found) requests.push({ deleteSheet: { sheetId: found["เริ่มต้น"] } } as never);
  await callGoogle(`${SHEET_API()}:batchUpdate`, { requests });
  return ids;
}

function tabs(): Promise<Record<string, number>> {
  if (gmem.tabs?.sheetId !== google!.sheetId) {
    const ready = openTabs();
    gmem.tabs = { sheetId: google!.sheetId, ready };
    ready.catch(() => (gmem.tabs = undefined));
  }
  return gmem.tabs!.ready;
}

// จำสภาพตอนอ่าน เพื่อเขียนกลับเฉพาะแถวที่เปลี่ยน
type Snapshot = { rows: Map<string, { index: number; cells: string }>; history: number; forms: string; settingRows: string[][] };
const snapshots = new WeakMap<Db, Snapshot>();

async function readSheet(): Promise<Db> {
  await tabs();
  const ranges = (Object.keys(TAB) as (keyof typeof TAB)[])
    .map((k) => `ranges=${encodeURIComponent(`'${TAB[k]}'!A2:${String.fromCharCode(64 + HEADERS[k].length)}`)}`)
    .join("&");
  const { valueRanges } = await callGoogle<{ valueRanges: { values?: string[][] }[] }>(`${SHEET_API()}/values:batchGet?${ranges}`);
  // Sheets ตัดช่องว่างท้ายแถวออก จึงเติมกลับให้ครบ
  const [caseRows, historyRows, categoryRows, settingRows] = (Object.keys(TAB) as (keyof typeof TAB)[]).map((k, i) =>
    (valueRanges[i].values ?? []).map((row) => HEADERS[k].map((_, col) => String(row[col] ?? ""))),
  );

  const cases: Case[] = [];
  const rows: Snapshot["rows"] = new Map();
  caseRows.forEach((row, i) => {
    if (row.every((v) => !v.trim())) return;
    const c = rowToCase(row, i + 2);
    if (rows.has(c.id)) throw new UserError(`พบรหัสเคส ${c.id} ซ้ำในแท็บ "${TAB.cases}" ผู้ดูแลระบบต้องลบแถวที่เกิน`, 500);
    cases.push(c);
    rows.set(c.id, { index: i + 1, cells: JSON.stringify(caseToRow(c)) });
  });
  cases.sort((a, b) => a.id.localeCompare(b.id)); // HR อาจเรียงตารางใหม่

  const history = historyRows
    .filter((r) => r[1])
    .map(([at, id, by, action, reason]) => {
      const time = Date.parse(at.replace(" ", "T") + "+07:00");
      return { at: new Date(Number.isNaN(time) ? 0 : time).toISOString(), id, by, action, reason };
    });

  const setting = (name: string) => settingRows.filter((r) => r[0].trim() === name && r[1].trim());
  const form = (kind: FormKind) => {
    const row = setting(SET[kind])[0];
    const key = row?.[1] ?? "";
    // กันแก้ค่าในตารางให้ชี้ไปไฟล์อื่นในเครื่อง
    if (!/^(forms\/[\w-]+\.pdf|drive:[\w-]+)$/.test(key)) throw new UserError(`ค่า "${SET[kind]}" ในแท็บ "${TAB.settings}" ไม่ถูกต้อง`, 500);
    const time = Date.parse(row[2].replace(" ", "T") + "+07:00");
    return { key, sample: key.endsWith("_sample.pdf"), at: new Date(Number.isNaN(time) ? 0 : time).toISOString() };
  };
  const hrEmails = setting(SET.hr).map((r) => r[1].trim().toLowerCase());
  const db: Db = {
    cases,
    history,
    categories: categoryRows.map((r) => r[0].trim()).filter(Boolean),
    settings: {
      hrEmails,
      notifyEmail: setting(SET.notify)[0]?.[1].trim() ?? hrEmails[0] ?? "",
      forms: { complaint: form("complaint"), investigation: form("investigation") },
    },
    outbox: (await readJson<Db["outbox"]>(OUTBOX_FILE)) ?? [],
  };
  snapshots.set(db, { rows, history: history.length, forms: JSON.stringify(db.settings.forms), settingRows });
  return db;
}

async function saveSheet(db: Db) {
  const before = snapshots.get(db)!;
  const ids = await tabs();
  const requests: unknown[] = [];
  const append = (tab: string, rows: string[][]) => {
    if (rows.length) requests.push({ appendCells: { sheetId: ids[tab], rows: toCells(rows), fields: "userEnteredValue" } });
  };
  const update = (tab: string, rowIndex: number, columnIndex: number, row: string[]) =>
    requests.push({ updateCells: { start: { sheetId: ids[tab], rowIndex, columnIndex }, rows: toCells([row]), fields: "userEnteredValue" } });

  const added: string[][] = [];
  for (const c of db.cases) {
    const row = caseToRow(c);
    const old = before.rows.get(c.id);
    if (!old) added.push(row);
    else if (old.cells !== JSON.stringify(row)) update(TAB.cases, old.index, 0, row);
  }
  append(TAB.cases, added);
  append(TAB.history, db.history.slice(before.history).map(historyToRow));
  if (JSON.stringify(db.settings.forms) !== before.forms) {
    for (const kind of ["complaint", "investigation"] as const) {
      const i = before.settingRows.findIndex((r) => r[0].trim() === SET[kind] && r[1].trim());
      update(TAB.settings, i + 1, 1, [db.settings.forms[kind].key, toThai(db.settings.forms[kind].at)]);
    }
  }
  // ส่งครั้งเดียว: เคสกับประวัติถูกบันทึกพร้อมกัน หรือไม่ถูกบันทึกเลย
  if (requests.length) await callGoogle(`${SHEET_API()}:batchUpdate`, { requests });
  // เมลจำลองล้มเหลวได้โดยไม่กระทบเคส และ Vercel ไม่ให้เขียนไฟล์
  if (!process.env.VERCEL) await writeJson(OUTBOX_FILE, db.outbox).catch((e) => console.error("Outbox error:", e));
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

/* ---------- จำกัดจำนวนครั้งที่ลองผิด ---------- */

type Limit = [key: string, max: number];
const ipOf = (req: NextRequest) => req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";

function checkMisses(limits: Limit[], message: string, field?: string) {
  const t = Date.now();
  for (const [key, max] of limits) {
    const m = shared.misses.get(key);
    if (m && m.until > t && m.count >= max) throw new UserError(message, 429, field);
  }
}

function addMiss(limits: Limit[]) {
  const t = Date.now();
  if (shared.misses.size > 5000) shared.misses.clear();
  for (const [key] of limits) {
    const m = shared.misses.get(key);
    shared.misses.set(key, m && m.until > t ? { ...m, count: m.count + 1 } : { count: 1, until: t + 15 * 60_000 });
  }
}

/* ---------- เข้าสู่ระบบ HR ---------- */

const PRODUCTION = process.env.NODE_ENV === "production";
const HR_PASSWORD = env("HR_PASSWORD");
// เลือกบัญชีได้เลยโดยไม่มีรหัสผ่าน ใช้ได้เฉพาะตอนพัฒนาในเครื่อง
const DEMO_LOGIN = !PRODUCTION && !HR_PASSWORD;
const COOKIE = "hrcc_session";
const SESSION_SECONDS = 8 * 3600;

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));
// คุกกี้มีลายเซ็น จึงใช้ได้แม้คำขอไปคนละเครื่อง เปลี่ยนรหัสผ่านแล้วทุกคนต้องเข้าใหม่
const sessionKey = sha256(["hrcc-session", HR_PASSWORD, googleEnv.clientSecret, googleEnv.refreshToken].join("\n"));
const sign = (payload: string) => createHmac("sha256", sessionKey).update(payload).digest("base64url");

function createSession(email: string): string {
  const payload = Buffer.from(JSON.stringify({ email, expires: Date.now() + SESSION_SECONDS * 1000 })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function sessionEmail(token: string): string | null {
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !same(signature, sign(payload))) return null;
  const { email, expires } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { email: string; expires: number };
  return expires > Date.now() ? email : null;
}

const sessionCookie = (value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${PRODUCTION ? "; Secure" : ""}`;

function requireHrSetup() {
  if (!DEMO_LOGIN && HR_PASSWORD.length < 12) {
    throw new UserError("ยังเข้าหน้า HR ไม่ได้ ผู้ดูแลระบบต้องตั้งค่า HR_PASSWORD อย่างน้อย 12 ตัวอักษร", 503);
  }
}

function requireHr(req: NextRequest, db: Db): string {
  requireHrSetup();
  const email = sessionEmail(req.cookies.get(COOKIE)?.value ?? "");
  if (!email || !db.settings.hrEmails.includes(email)) throw new UserError("กรุณาเข้าสู่ระบบ HR", 401);
  return email;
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
  const limits: Limit[] = [[`ip:${ipOf(req)}`, 10], ["all", 200]];
  checkMisses(limits, "กรอกเลขเคสผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่", field);
  const code = normalizeCode(input);
  const found = db.cases.find((c) => c.code === code);
  if (found) return found;
  addMiss(limits);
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
  const key = await storePdf(`cases/${c.id}`, `${base}_v${c[list].length + 1}.pdf`, pdf.bytes);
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
  sheetUrl: google ? `https://docs.google.com/spreadsheets/d/${google.sheetId}/edit` : null,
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
    // ชื่อไม่ซ้ำ เก็บไฟล์เก่าไว้ให้เคสที่อนุมัติไปแล้ว
    const name = google ? `${FORM_NAMES[kind]}_${toThai(now()).replaceAll(":", "-")}` : `${kind}_${Date.now()}`;
    const key = await storePdf("forms", `${name}.pdf`, pdf.bytes);
    db.settings.forms[kind] = { key, sample: false, at: now() };
    db.history.push({ at: now(), id: "-", by, action: `เปลี่ยนแบบฟอร์ม${FORM_NAMES[kind]}`, reason: "" });
    return hrState(db, by);
  });
}

/* ---------- ส่งไฟล์ ---------- */

async function sendPdf(key: string, filename: string, download = false) {
  return new Response(await loadPdf(key), {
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
  // บนเว็บจริงห้ามเก็บข้อมูลลงเครื่อง
  if (PRODUCTION && !google) {
    return json({ error: "ระบบยังตั้งค่าไม่ครบ ผู้ดูแลระบบต้องใส่ค่า GOOGLE_* ทั้ง 4 ค่าในที่วางระบบ แล้ว deploy ใหม่" }, { status: 503 });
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
    return json({ categories: await getCategories() });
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
        requireHrSetup();
        const limits: Limit[] = [[`login:${ipOf(req)}`, 10]];
        checkMisses(limits, "เข้าสู่ระบบผิดหลายครั้งเกินไป กรุณารอ 15 นาทีแล้วลองใหม่");
        const email = String(body.email ?? "").trim().toLowerCase();
        const passwordOk = DEMO_LOGIN || same(String(body.password ?? ""), HR_PASSWORD);
        const state = await withDb((db) => {
          if (passwordOk && db.settings.hrEmails.includes(email)) return hrState(db, email);
          addMiss(limits);
          throw new UserError("อีเมลหรือรหัสผ่านไม่ถูกต้อง", 403);
        }, false);
        return json(state, { headers: { "Set-Cookie": sessionCookie(createSession(email), SESSION_SECONDS) } });
      }
      case "hrLogout":
        return json({ ok: true }, { headers: { "Set-Cookie": sessionCookie("", 0) } });
      case "hrDemoAccounts":
        // บนเว็บจริงไม่บอกว่าอีเมลไหนมีสิทธิ์
        requireHrSetup();
        return json({ emails: DEMO_LOGIN ? await withDb((db) => db.settings.hrEmails, false) : null });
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
