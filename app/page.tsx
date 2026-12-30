"use client";

import type { PDFDocumentProxy } from "pdfjs-dist";
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

/* ---------- ข้อมูลและการเรียกหลังบ้าน ---------- */

type FileInfo = { name: string; size: number; at: string };
type Case = {
  id: string;
  code: string;
  status: "REVIEW" | "APPROVAL" | "REPLY" | "FINAL" | "DONE" | "FIX" | "REJECTED" | "CANCELLED";
  endedStep: number | null;
  name: string;
  employee: string;
  dept: string;
  categories: string[];
  categoryOther: string;
  detail: string;
  notice: { kind: string; reason: string; at: string } | null;
  stepDates: Record<string, string>;
  complaintFile: FileInfo | null;
  replyFile: FileInfo | null;
};

const MAX_FILE = 10 * 1024 * 1024;
const FORM_URL = "/api?form=complaint";

class ApiError extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

async function request(data: Record<string, string>, file?: File | null): Promise<Response> {
  let res: Response;
  try {
    if (file) {
      const form = new FormData();
      for (const [k, v] of Object.entries(data)) form.set(k, v);
      form.set("file", file);
      res = await fetch("/api", { method: "POST", body: form });
    } else {
      res = await fetch("/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
    }
  } catch {
    throw new ApiError("เชื่อมต่อไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่ ข้อมูลที่กรอกยังอยู่");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    // 413 ที่ไม่มีข้อความ มาจากที่วางระบบ (Vercel รับได้ 4.5 MB)
    if (res.status === 413 && !err?.field) throw new ApiError("เว็บรับไฟล์นี้ไม่ได้เพราะใหญ่เกินไป กรุณาย่อไฟล์ให้เล็กกว่า 4 MB", file ? "file" : undefined);
    throw new ApiError(err?.error ?? "ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง", err?.field);
  }
  return res;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : "เกิดข้อผิดพลาด กรุณาลองใหม่");

// รหัสคำขอ ส่งซ้ำด้วยรหัสเดิมจะไม่เกิดเคสซ้ำ
const makeId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

const formatDate = (iso: string) =>
  new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" }).format(new Date(iso));
const formatSize = (n: number) =>
  n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

async function checkPdf(file: File): Promise<string> {
  if (file.size > MAX_FILE) return "ไฟล์ใหญ่เกิน 10 MB";
  const head = await file.slice(0, 5).text().catch(() => "");
  return head === "%PDF-" ? "" : "รับเฉพาะไฟล์ PDF";
}

/* ---------- สลับหน้าด้วย # เพื่อให้ปุ่มย้อนกลับของมือถือใช้ได้ ---------- */

// เลื่อนกรอบขาวทั้งแผ่น: up = ขึ้นมาจากขอบล่าง, down = ลงไปจนพ้นจอ
// ใช้ translate ไม่ใช่ transform เพราะ usePullCard ใช้ transform อยู่
const FALL = 280;
function slideCard(box: HTMLElement | null | undefined, way: "up" | "down") {
  if (!box || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  // ถ้ากดระหว่างที่ยังเลื่อนไม่สุด ให้ไปต่อจากตำแหน่งปัจจุบัน
  const now = parseFloat(getComputedStyle(box).translate.split(" ")[1]) || 0;
  const off = `0 ${Math.max(0, now + window.innerHeight - box.getBoundingClientRect().top)}px`;
  box.getAnimations().forEach((a) => a.cancel());
  return way === "up"
    ? box.animate({ translate: [off, "0 0"] }, { duration: 520, easing: "cubic-bezier(0.22, 1, 0.36, 1)" })
    : box.animate({ translate: [`0 ${now}px`, off] }, { duration: FALL, easing: "cubic-bezier(0.4, 0, 0.9, 0.6)", fill: "forwards" });
}

const visibleCard = (selector: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.getClientRects().length > 0);

// หน้าที่แสดงอยู่ ตามหลัง # เล็กน้อยตอนกลับหน้าแรก เพราะรอให้กรอบขาวเลื่อนลงก่อน
let shown: string | null = null;
const readHash = () => window.location.hash.slice(1);

function subscribeHash(cb: () => void) {
  let timer = 0;
  let fall: Animation | null = null;
  const swap = () => {
    shown = readHash();
    cb();
    fall?.cancel(); // ฟอร์มยังอยู่ในหน้า (แค่ซ่อน) ต้องคืนตำแหน่งให้
    fall = null;
  };
  const change = () => {
    window.clearTimeout(timer);
    fall?.cancel();
    fall = readHash() === "" && shown !== "" ? slideCard(visibleCard("main[data-sheet]"), "down") : null;
    if (fall) timer = window.setTimeout(swap, FALL);
    else swap();
  };
  shown = readHash();
  window.history.scrollRestoration = "manual"; // ไม่ให้หน้ากระโดดก่อนกรอบขาวเลื่อนลง
  window.addEventListener("hashchange", change);
  return () => {
    window.clearTimeout(timer);
    fall?.cancel();
    shown = null;
    window.removeEventListener("hashchange", change);
  };
}
const useHash = () => useSyncExternalStore(subscribeHash, () => shown ?? readHash(), () => "");
const go = (view: string) => {
  window.location.hash = view;
};

/* ---------- ชิ้นส่วนหน้าจอ ---------- */

const btn =
  "flex min-h-12 w-full items-center justify-center gap-2 rounded-full px-6 text-center font-medium transition-colors disabled:opacity-60";
const btnMain = `${btn} bg-main text-white hover:bg-deep`;
const btnLine = `${btn} border-[1.5px] border-main bg-white text-main hover:bg-soft`;
const input =
  "block min-h-12 w-full rounded-2xl border bg-white px-4 py-2.5 text-base text-ink placeholder:text-muted";
const borderOf = (error?: string) => (error ? "border-bad" : "border-edge");

// วงหมุนพร้อมข้อความ ใช้ในปุ่มระหว่างรอ
const Wait = ({ text }: { text: string }) => (
  <span className="inline-flex items-center justify-center gap-2">
    <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
    {text}
  </span>
);

function Brand({ className = "" }: { className?: string }) {
  return (
    <span className={`font-semibold ${className}`}>
      HR <span className="text-mint">Case Center</span>
    </span>
  );
}

// ดึงหน้าจอด้วยนิ้ว ล้อเมาส์ หรือทัชแพด: กรอบขาวตามมาแบบหน่วง ไม่เกิน max px แล้วเด้งกลับ
// ปกติดึงได้เฉพาะลงตอนอยู่บนสุด ถ้าหน้าพอดีจอจนเลื่อนไม่ได้ ดึงได้ทั้งขึ้นและลง
function usePullCard(enabled: boolean, max = 64) {
  const page = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLElement>(null);

  useEffect(() => {
    const area = page.current;
    const box = card.current;
    if (!enabled || !area || !box) return;
    const root = document.documentElement;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    let from: number | null = null; // ตำแหน่งนิ้วตอนเริ่มดึง
    let last = 0;
    let wheel = 0; // แรงดึงสะสมจากล้อเมาส์
    let timer = 0;
    let bothWays = false;

    const fits = () => root.scrollHeight <= window.innerHeight + 1;
    const inDialog = (e: UIEvent) => Boolean((e.target as Element).closest("dialog"));
    const draw = (distance: number, transition: string) => {
      box.style.transition = transition;
      box.style.transform = `translateY(${Math.sign(distance) * max * (1 - Math.exp(-Math.abs(distance) / 140))}px)`;
    };
    const release = () => {
      if (from === null && wheel === 0) return;
      from = null;
      wheel = 0;
      window.clearTimeout(timer);
      box.style.transition = calm.matches ? "" : "transform 600ms cubic-bezier(0.22, 1, 0.36, 1)";
      box.style.transform = "";
    };

    const start = (e: TouchEvent) => {
      last = e.touches[0].clientY;
    };
    const move = (e: TouchEvent) => {
      const y = e.touches[0].clientY;
      const previous = last;
      last = y;
      // ไม่ยุ่งกับการซูมสองนิ้ว ตอนคีย์บอร์ดเปิด และหน้าต่างที่เปิดซ้อนอยู่
      const view = window.visualViewport;
      const skip = e.touches.length > 1 || (view && (view.scale > 1.01 || view.height < window.innerHeight - 100)) || inDialog(e);
      if (skip || window.scrollY > 0) return release();
      if (from === null) {
        bothWays = fits();
        if (y === previous || (y < previous && !bothWays)) return;
        from = previous;
      }
      const distance = y - from;
      if (distance <= 0 && !bothWays) return release();
      if (e.cancelable) e.preventDefault();
      draw(distance, "none");
    };
    const roll = (e: WheelEvent) => {
      const step = -e.deltaY * (e.deltaMode === 1 ? 33 : 1); // บางเบราว์เซอร์นับเป็นบรรทัด
      if (e.ctrlKey || calm.matches || from !== null || Math.abs(e.deltaX) >= Math.abs(step) || inDialog(e)) return;
      if (window.scrollY > 0) return release();
      if (wheel === 0) {
        bothWays = fits();
        if (step < 0 && !bothWays) return;
      }
      // แรงเก่าค่อยๆ หายไป ทัชแพดที่ยังไหลต่อเองจึงไม่ทำให้กรอบค้าง
      const pull = wheel * 0.85 + step;
      if (pull === 0 || (pull < 0 && !bothWays)) return release();
      wheel = pull;
      draw(wheel, "transform 120ms ease-out");
      window.clearTimeout(timer);
      timer = window.setTimeout(release, 100);
    };

    // ปิดการดึงของเบราว์เซอร์เอง ไม่ให้ซ้อนกับของเรา
    root.style.overscrollBehaviorY = "none";
    area.addEventListener("touchstart", start, { passive: true });
    area.addEventListener("touchmove", move, { passive: false });
    area.addEventListener("touchend", release);
    area.addEventListener("touchcancel", release);
    area.addEventListener("wheel", roll, { passive: true });
    return () => {
      window.clearTimeout(timer);
      root.style.overscrollBehaviorY = "";
      area.removeEventListener("touchstart", start);
      area.removeEventListener("touchmove", move);
      area.removeEventListener("touchend", release);
      area.removeEventListener("touchcancel", release);
      area.removeEventListener("wheel", roll);
    };
  }, [enabled, max]);

  return { page, card };
}

// -mb คือให้กรอบขาวยาวเลยขอบล่าง ดึงขึ้นแล้วจึงไม่เห็นพื้นเขียวข้างใต้
// cover = แถบเขียวและปุ่มย้อนกลับอยู่กับที่ กรอบขาวเลื่อนขึ้นไปทับ
function Screen({ title, heading, sub, cover = false, children }: { title: string; heading: string; sub?: string; cover?: boolean; children: ReactNode }) {
  const { page, card } = usePullCard(cover);
  return (
    <div ref={page} className="flex min-h-dvh flex-col overflow-clip bg-main">
      <header className={`mx-auto flex w-full max-w-xl items-center gap-3 px-5 py-4 text-white ${cover ? "sticky top-0" : ""}`}>
        <button
          type="button"
          onClick={() => go("")}
          aria-label="กลับหน้าแรก"
          className="grid size-12 shrink-0 place-items-center rounded-full bg-deep"
        >
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <span className="font-medium">{title}</span>
        <Brand className="ml-auto text-sm" />
      </header>
      <main ref={card} data-sheet className={`flex-1 rounded-t-[28px] bg-white px-5 pt-7 ${cover ? "relative z-10 -mb-20 pb-60 shadow-[0_-4px_16px_rgb(0_0_0/0.2)]" : "pb-40"}`}>
        <div className="mx-auto max-w-xl">
          <div className="mb-6 text-center">
            <h1 className="text-xl font-semibold break-words text-main">{heading}</h1>
            {sub && <p className="text-sm text-muted">{sub}</p>}
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}

function Field({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div id={`field-${id}`} className="mb-5 scroll-mt-6">
      <label htmlFor={id} className="mb-1 block font-medium">
        {label}
      </label>
      {children}
      {error && (
        <p id={`${id}-error`} role="alert" className="mt-1 text-sm text-bad">
          {error}
        </p>
      )}
      {hint && <div className="mt-1 text-sm text-muted">{hint}</div>}
    </div>
  );
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="mb-4 rounded-2xl border border-bad bg-[#FBE9E7] px-4 py-3 text-sm text-bad">
      {children}
    </p>
  );
}

function PdfIcon() {
  return <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-soft text-xs font-semibold text-main">PDF</span>;
}

function FilePicker({
  id,
  file,
  onPick,
  error,
  emptyText = "แตะเพื่อเลือกไฟล์ PDF",
}: {
  id: string;
  file: File | null;
  onPick: (file: File | null, error: string) => void;
  error?: string;
  emptyText?: string;
}) {
  return (
    <div className={`press relative flex min-h-16 items-center gap-3 rounded-2xl border p-3 focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-gold ${borderOf(error)}`}>
      <PdfIcon />
      <span className="min-w-0">
        <span className="block font-medium break-words text-main">{file ? file.name : emptyText}</span>
        <span className="block text-sm text-muted">
          {file ? `${formatSize(file.size)} · แตะเพื่อเปลี่ยนไฟล์` : "ไม่เกิน 10 MB แนะนำให้เล็กกว่า 4 MB"}
        </span>
      </span>
      <input
        id={id}
        type="file"
        accept="application/pdf,.pdf"
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : undefined}
        className="absolute inset-0 w-full cursor-pointer text-base opacity-0"
        onChange={async (e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          if (!picked) return;
          const problem = await checkPdf(picked);
          onPick(problem ? null : picked, problem);
        }}
      />
    </div>
  );
}

function CodeInput({ id, value, onChange, error }: { id: string; value: string; onChange: (v: string) => void; error?: string }) {
  return (
    <input
      id={id}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="HR-XXXXXXXX"
      autoCapitalize="characters"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      maxLength={30}
      aria-invalid={!!error}
      aria-describedby={error ? `${id}-error` : undefined}
      className={`${input} uppercase placeholder:normal-case ${borderOf(error)}`}
    />
  );
}

/* ---------- ฟอร์มยื่นคำร้อง (ใช้ทั้งยื่นใหม่และแก้ตามที่ HR ขอ) ---------- */

type Values = Record<
  "name" | "email" | "employee" | "dept" | "category" | "categoryOther" | "detail" | "refCode",
  string
>;
const EMPTY: Values = { name: "", email: "", employee: "", dept: "", category: "", categoryOther: "", detail: "", refCode: "" };
const ORDER = ["name", "email", "employee", "dept", "category", "categoryOther", "detail", "file", "refCode"];

function ComplaintForm({ categories, editing, onDone }: { categories: string[]; editing?: Case; onDone: (res: Response) => Promise<void> }) {
  const [values, setValues] = useState<Values>(
    editing
      ? { ...EMPTY, employee: editing.employee, dept: editing.dept, category: editing.categories[0] ?? "", categoryOther: editing.categoryOther, detail: editing.detail }
      : EMPTY,
  );
  const [file, setFile] = useState<File | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const requestId = useRef("");
  const prefix = editing ? "fix-" : "new-";

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function check(key: string): string {
    const v = (values[key as keyof Values] ?? "").trim();
    switch (key) {
      case "name":
        return editing || v ? "" : "กรุณากรอกชื่อหัวหน้า";
      case "email":
        if (editing) return "";
        return !v ? "กรุณากรอกอีเมล" : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? "" : "รูปแบบอีเมลไม่ถูกต้อง";
      case "employee":
        return v ? "" : "กรุณากรอกชื่อหรือรหัสพนักงาน";
      case "dept":
        return v ? "" : "กรุณากรอกแผนก";
      case "category":
        return v ? "" : "กรุณาเลือกประเภทความผิด";
      case "categoryOther":
        return values.category !== "อื่นๆ" || v ? "" : "กรุณาระบุประเภทความผิด";
      case "detail":
        return v ? "" : "กรุณากรอกรายละเอียด";
      case "file":
        return file || editing ? "" : errors.file || "กรุณาแนบไฟล์ PDF";
      default:
        return "";
    }
  }

  const jumpTo = (key: string) => {
    document.getElementById(`field-${prefix}${key}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    document.getElementById(prefix + key)?.focus({ preventScroll: true });
  };

  async function send(e: { preventDefault(): void }) {
    e.preventDefault();
    if (busy) return;
    setFailure("");
    const found = Object.fromEntries(ORDER.map((k) => [k, check(k)]).filter(([, m]) => m));
    setErrors(found);
    const first = ORDER.find((k) => found[k]);
    if (first) return jumpTo(first);

    setBusy(true);
    requestId.current ||= makeId();
    try {
      const res = await request(
        {
          ...values,
          action: editing ? "resubmit" : "submit",
          requestId: requestId.current,
          ...(editing ? { code: editing.code } : {}),
        },
        file,
      );
      await onDone(res);
      requestId.current = "";
      setValues(EMPTY);
      setFile(null);
      setDirty(false);
    } catch (err) {
      const field = err instanceof ApiError ? err.field : undefined;
      if (field && ORDER.includes(field)) {
        setErrors({ [field]: messageOf(err) });
        jumpTo(field);
      } else setFailure(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  const bind = (key: keyof Values) => ({
    id: prefix + key,
    value: values[key],
    "aria-invalid": !!errors[key],
    "aria-describedby": errors[key] ? `${prefix}${key}-error` : undefined,
    onChange: (e: { target: { value: string } }) => {
      setDirty(true);
      setValues((old) => ({ ...old, [key]: e.target.value }));
      if (errors[key]) setErrors((old) => ({ ...old, [key]: "" }));
    },
    onBlur: () => setErrors((old) => ({ ...old, [key]: check(key) })),
    // มือถือ: รอคีย์บอร์ดขึ้นก่อน แล้วเลื่อนช่องพร้อมชื่อช่องให้พ้นคีย์บอร์ด
    onFocus: () => {
      if (!window.matchMedia("(pointer: coarse)").matches) return;
      setTimeout(() => document.getElementById(`field-${prefix}${key}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 300);
    },
    className: `${input} ${borderOf(errors[key])}`,
  });
  const field = (key: string) => ({ id: prefix + key, error: errors[key] });

  return (
    <form onSubmit={send} noValidate>
      {!editing && (
        <>
          <Field {...field("name")} label="ชื่อหัวหน้าผู้ยื่น">
            <input {...bind("name")} autoComplete="name" maxLength={200} />
          </Field>
          <Field {...field("email")} label="อีเมลหัวหน้า" hint="ใช้ส่งเลขเคสและแจ้งเตือน">
            <input {...bind("email")} type="email" inputMode="email" autoComplete="email" autoCapitalize="none" autoCorrect="off" maxLength={254} />
          </Field>
        </>
      )}
      <Field {...field("employee")} label="ชื่อหรือรหัสพนักงานที่ถูกร้องเรียน">
        <input {...bind("employee")} autoComplete="off" maxLength={200} />
      </Field>
      <Field {...field("dept")} label="แผนกของพนักงาน">
        <input {...bind("dept")} autoComplete="off" maxLength={200} />
      </Field>
      <Field {...field("category")} label="ประเภทความผิด" hint="ถ้าผิดหลายด้าน ให้เลือกความผิดหลัก แล้วเขียนส่วนที่เหลือในรายละเอียด">
        <select {...bind("category")}>
          <option value="">เลือกประเภทความผิด</option>
          {categories.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </Field>
      {values.category === "อื่นๆ" && (
        <Field {...field("categoryOther")} label="ระบุประเภทความผิด">
          <input {...bind("categoryOther")} autoComplete="off" maxLength={200} />
        </Field>
      )}
      <Field {...field("detail")} label="รายละเอียด">
        <textarea
          {...bind("detail")}
          rows={4}
          maxLength={5000}
          className={`${input} field-sizing-content max-h-[40dvh] min-h-32 ${borderOf(errors.detail)}`}
        />
      </Field>
      <Field
        {...field("file")}
        label="ใบร้องเรียนที่กรอกแล้ว (PDF)"
        hint={
          <>
            ยังไม่มีแบบฟอร์ม?{" "}
            <a href={FORM_URL} download className="inline-block py-1 font-medium text-main underline">
              ดาวน์โหลดที่นี่
            </a>
          </>
        }
      >
        <FilePicker
          id={`${prefix}file`}
          file={file}
          error={errors.file}
          emptyText={editing?.complaintFile ? `ใช้ไฟล์เดิม: ${editing.complaintFile.name} (แตะเพื่อเปลี่ยน)` : undefined}
          onPick={(picked, problem) => {
            setDirty(true);
            setFile(picked);
            setErrors((old) => ({ ...old, file: problem }));
          }}
        />
      </Field>
      {!editing && (
        <Field {...field("refCode")} label="เลขเคสเดิมที่อ้างอิง (ถ้ามี)" hint="ใช้เมื่อยื่นใหม่หลังเคสเดิมถูกปฏิเสธ">
          <CodeInput
            id={`${prefix}refCode`}
            value={values.refCode}
            error={errors.refCode}
            onChange={(v) => {
              setDirty(true);
              setValues((old) => ({ ...old, refCode: v }));
              setErrors((old) => ({ ...old, refCode: "" }));
            }}
          />
        </Field>
      )}
      {failure && <Alert>{failure}</Alert>}
      <button className={btnMain} disabled={busy}>
        {busy ? <Wait text="กำลังส่ง กรุณารอสักครู่…" /> : editing ? "ส่งข้อมูลที่แก้ไขแล้ว" : "ส่งคำร้อง"}
      </button>
    </form>
  );
}

/* ---------- ดู PDF ซ้อนในหน้าเดิม ปุ่มย้อนกลับของมือถือจึงแค่ปิดไฟล์ ---------- */

// ไฟล์สแกนบางแบบต้องใช้ตัวถอดภาพ โหลดเฉพาะเมื่อเจอไฟล์แบบนั้น
class PdfDecoders {
  async fetch({ filename }: { filename: string }) {
    const url = {
      "jbig2.wasm": new URL("pdfjs-dist/wasm/jbig2.wasm", import.meta.url),
      "openjpeg.wasm": new URL("pdfjs-dist/wasm/openjpeg.wasm", import.meta.url),
    }[filename];
    const res = url && (await fetch(url));
    if (!res?.ok) throw new Error(`โหลด ${filename} ไม่ได้`);
    return new Uint8Array(await res.arrayBuffer());
  }
}

// ตัวอ่าน PDF ไฟล์ใหญ่ โหลดเมื่อเปิดดูครั้งแรกเท่านั้น
async function readPdf(blob: Blob): Promise<PDFDocumentProxy> {
  const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
  pdf.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();
  const data = new Uint8Array(await blob.arrayBuffer());
  return pdf.getDocument({ data, BinaryDataFactory: PdfDecoders, useWorkerFetch: false }).promise;
}

// เพิ่มประวัติ 1 ชั้นตอนกดเปิด ให้ปุ่มย้อนกลับมาถอยชั้นนี้แทนการออกจากหน้า
// เรียกผ่าน prototype เพราะ Next.js ครอบ pushState ไว้ และจะโหลดหน้าใหม่เมื่อกดไปข้างหน้า
const pushPdfHistory = () => History.prototype.pushState.call(window.history, null, "");

function PdfPage({ doc, n, width }: { doc: PDFDocumentProxy; n: number; width: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(1.414);
  const [near, setNear] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const watch = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { rootMargin: "800px" });
    watch.observe(ref.current!);
    return () => watch.disconnect();
  }, []);

  // วาดเฉพาะหน้าที่อยู่ใกล้จอ และคืนหน่วยความจำเมื่อเลื่อนพ้น
  useEffect(() => {
    const canvas = ref.current;
    if (!near || !canvas) return;
    let stop = () => {};
    let stopped = false;
    (async () => {
      const page = await doc.getPage(n);
      if (stopped) return;
      const base = page.getViewport({ scale: 1 });
      const height = (width * base.height) / base.width;
      setRatio(base.height / base.width);
      const sharp = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(8_000_000 / (width * height)));
      const viewport = page.getViewport({ scale: (width / base.width) * sharp });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const task = page.render({ canvas, viewport });
      stop = () => task.cancel();
      await task.promise;
      setFailed(false);
    })().catch(() => {
      if (!stopped) setFailed(true);
    });
    return () => {
      stopped = true;
      stop();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [doc, n, width, near]);

  return (
    <div className="relative mx-auto mb-3 bg-white shadow" style={{ width, height: width * ratio }}>
      <canvas ref={ref} role="img" aria-label={`หน้า ${n} จาก ${doc.numPages}`} className="block size-full" />
      {failed && <p className="absolute inset-0 grid place-items-center p-4 text-center text-bad">แสดงหน้านี้ไม่ได้ กรุณากดดาวน์โหลด</p>}
    </div>
  );
}

const ZOOMS = [1, 1.5, 2, 3];

function PdfViewer({ name, load, onClose }: { name: string; load: () => Promise<Blob>; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const leaving = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [blob, setBlob] = useState<Blob | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState("");
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(0);
  const loadFile = useEffectEvent(load);
  const closed = useEffectEvent(onClose);

  // ทุกทางออกผ่านปุ่มย้อนกลับของเบราว์เซอร์ทางเดียว ประวัติจึงไม่ค้าง
  function leave() {
    if (leaving.current) return;
    leaving.current = true;
    window.history.back();
  }

  useEffect(() => {
    const box = dialog.current!;
    box.showModal();
    document.documentElement.style.overflow = "hidden"; // ไม่ให้หน้าเดิมเลื่อนตาม
    const onBack = () => closed();
    window.addEventListener("popstate", onBack);
    const size = new ResizeObserver(([e]) => setWidth(Math.floor(Math.min(e.contentRect.width, 900))));
    size.observe(area.current!);
    return () => {
      window.removeEventListener("popstate", onBack);
      size.disconnect();
      box.close();
      document.documentElement.style.overflow = "";
    };
  }, []);

  useEffect(() => {
    let stopped = false;
    let opened: PDFDocumentProxy | null = null;
    (async () => {
      const file = await loadFile();
      if (stopped) return;
      setBlob(file);
      try {
        opened = await readPdf(file);
      } catch (e) {
        console.error(e);
        throw new Error("แสดงไฟล์นี้ในหน้าเว็บไม่ได้ กรุณากดดาวน์โหลดเพื่อเปิดดู");
      }
      if (stopped) void opened.loadingTask.destroy();
      else setDoc(opened);
    })().catch((e) => {
      if (!stopped) setError(messageOf(e));
    });
    return () => {
      stopped = true;
      void opened?.loadingTask.destroy();
    };
  }, [attempt]);

  function save() {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  const round = "grid size-12 shrink-0 place-items-center rounded-full bg-deep text-xl disabled:opacity-50";
  return (
    <dialog
      ref={dialog}
      aria-label={name}
      onCancel={(e) => {
        e.preventDefault();
        leave();
      }}
      onClose={() => {
        if (dialog.current && !dialog.current.open) leave();
      }}
      className="m-0 h-dvh max-h-none w-full max-w-none bg-main text-ink"
    >
      <div className="flex h-full flex-col">
        <header className="flex items-center gap-2 px-4 py-3 text-white">
          <button type="button" onClick={leave} aria-label="ปิดไฟล์ กลับหน้าเดิม" className={round}>
            <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M15 5l-7 7 7 7" />
            </svg>
          </button>
          <span className="min-w-0 flex-1 px-1">
            <span className="block truncate font-medium">{name}</span>
            <span className="block text-xs text-mint">HR Case Center</span>
          </span>
          <button type="button" onClick={() => setZoom(zoom - 1)} disabled={!doc || zoom === 0} aria-label="ย่อ" className={round}>
            −
          </button>
          <button type="button" onClick={() => setZoom(zoom + 1)} disabled={!doc || zoom === ZOOMS.length - 1} aria-label="ขยาย" className={round}>
            +
          </button>
          <button type="button" onClick={save} disabled={!blob} aria-label="ดาวน์โหลด" className={round}>
            <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M12 4v11m-5-5l5 5 5-5M5 20h14" />
            </svg>
          </button>
        </header>
        <div ref={area} className="flex-1 overflow-auto overscroll-contain bg-line p-3">
          {error ? (
            <div role="alert" className="mx-auto max-w-sm py-16 text-center">
              <p className="mb-4 text-bad">{error}</p>
              <button
                type="button"
                onClick={() => {
                  setError("");
                  setAttempt(attempt + 1);
                }}
                className="min-h-12 rounded-full bg-main px-8 font-medium text-white"
              >
                ลองใหม่
              </button>
            </div>
          ) : doc && width ? (
            Array.from({ length: doc.numPages }, (_, i) => <PdfPage key={i} doc={doc} n={i + 1} width={width * ZOOMS[zoom]} />)
          ) : (
            <p role="status" className="py-16 text-center text-muted">
              <Wait text="กำลังโหลดไฟล์…" />
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}

/* ---------- เปิดไฟล์ PDF: โหลดเมื่อกด และเก็บไว้จนกว่าจะปิดหน้า ---------- */

function FileButton({ code, kind, name, label, version, download }: { code: string; kind: string; name: string; label?: string; version: string; download?: boolean }) {
  const [state, setState] = useState<"" | "busy" | "error">("");
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState(false);
  const cache = useRef<{ version: string; blob: Blob } | null>(null);

  async function load() {
    if (cache.current?.version !== version) {
      cache.current = { version, blob: await (await request({ action: "file", code, kind })).blob() };
    }
    return cache.current.blob;
  }

  async function open() {
    if (!download) {
      pushPdfHistory();
      setViewing(true);
      return;
    }
    setState("busy");
    try {
      const url = URL.createObjectURL(await load());
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setState("");
    } catch (e) {
      setError(messageOf(e));
      setState("error");
    }
  }

  const status = state === "busy" ? <Wait text="กำลังโหลด…" /> : state === "error" ? "ลองใหม่" : "";
  return (
    <div className="mt-2">
      {label ? (
        <button type="button" className={btnLine} onClick={open} disabled={state === "busy"}>
          {status || label}
        </button>
      ) : (
        <button
          type="button"
          onClick={open}
          disabled={state === "busy"}
          className="flex w-full items-center gap-3 rounded-2xl border border-line p-2.5 text-left hover:bg-soft"
        >
          <PdfIcon />
          <span className="min-w-0 flex-1 font-medium break-words text-main">{name}</span>
          <span className="shrink-0 text-sm text-main underline">{status || "เปิดดู"}</span>
        </button>
      )}
      {viewing && <PdfViewer name={name} load={load} onClose={() => setViewing(false)} />}
      {state === "error" && (
        <p role="alert" className="mt-1 text-sm text-bad">
          {error}
        </p>
      )}
    </div>
  );
}

/* ---------- หน้าติดตามสถานะ ---------- */

const CURRENT = { FIX: 1, REVIEW: 2, APPROVAL: 3, REPLY: 4, FINAL: 5, DONE: 6 } as const;
const SUMMARY: Record<Case["status"], string> = {
  FIX: "รอหัวหน้าแก้ไขข้อมูล",
  REVIEW: "รอ HR ตรวจสอบ",
  APPROVAL: "รอ HR อนุมัติ",
  REPLY: "รอหัวหน้าส่งใบสอบสวนกลับ",
  FINAL: "รอ HR ตรวจเอกสาร",
  DONE: "เสร็จสิ้น",
  REJECTED: "คำร้องถูกปฏิเสธ",
  CANCELLED: "เคสถูกยกเลิก",
};

function Step({ n, title, item, last, children }: { n: number; title: string; item: Case; last?: boolean; children?: ReactNode }) {
  const ended = item.status === "REJECTED" || item.status === "CANCELLED";
  const current = ended ? (item.endedStep ?? 1) : CURRENT[item.status as keyof typeof CURRENT];
  const done = n < current;
  const active = n === current;
  const waitingBoss = active && (item.status === "FIX" || item.status === "REPLY");

  const [dot, mark, word] = done
    ? ["bg-main text-white", "✓", "เสร็จแล้ว"]
    : active && item.status === "REJECTED"
      ? ["bg-bad text-white", "✕", "ปฏิเสธ"]
      : active && item.status === "CANCELLED"
        ? ["bg-off text-white", "–", "ยกเลิก"]
        : waitingBoss
          ? ["bg-gold text-deep", "!", "รอคุณดำเนินการ"]
          : active
            ? ["border-2 border-main bg-white text-main", n, "HR กำลังดำเนินการ"]
            : [ended ? "bg-[#ECEEED] text-off" : "bg-soft text-main", n, "ยังไม่ถึงขั้นนี้"];
  const date = item.stepDates[n];

  return (
    <li className="relative pb-7 pl-14" aria-current={active ? "step" : undefined}>
      {!last && <span className={`absolute top-10 bottom-0 left-[19px] w-0.5 ${done ? "bg-main" : "bg-line"}`} aria-hidden />}
      <span className={`absolute top-0 left-0 grid size-10 place-items-center rounded-full font-semibold ${dot}`} aria-hidden>
        {mark}
      </span>
      <h2 className="pt-1.5 font-semibold text-main">{title}</h2>
      <p className="text-sm text-muted">
        {word}
        {done && date && ` · ${formatDate(date)}`}
      </p>
      {active && item.notice && (
        <div className={`mt-2 rounded-2xl border px-4 py-3 text-sm ${item.status === "REJECTED" ? "border-bad bg-[#FBE9E7]" : item.status === "CANCELLED" ? "border-off bg-[#F3F4F4]" : "border-gold bg-[#FFF8E3]"}`}>
          <p className="font-medium">
            {item.notice.kind} · {formatDate(item.notice.at)}
          </p>
          <p className="break-words whitespace-pre-wrap">{item.notice.reason}</p>
        </div>
      )}
      {children}
    </li>
  );
}

function ReplyUpload({ item, onUpdate }: { item: Case; onUpdate: (c: Case) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const requestId = useRef("");

  async function send() {
    if (!file) return setError((old) => old || "กรุณาเลือกไฟล์ PDF");
    setBusy(true);
    setError("");
    requestId.current ||= makeId();
    try {
      onUpdate(await (await request({ action: "reply", code: item.code, requestId: requestId.current }, file)).json());
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-3">
      <div>
        <label htmlFor="reply-file" className="mb-1 block text-sm font-medium">
          ใบสอบสวนที่กรอกแล้ว (PDF)
        </label>
        <FilePicker
          id="reply-file"
          file={file}
          error={error}
          onPick={(picked, problem) => {
            setFile(picked);
            setError(problem);
          }}
        />
        {error && (
          <p id="reply-file-error" role="alert" className="mt-1 text-sm text-bad">
            {error}
          </p>
        )}
        <p className="mt-1 text-sm text-muted">สแกนเป็น PDF ได้ด้วยแอป Google Drive หรือแอปโน้ตบน iPhone</p>
      </div>
      <button type="button" className={btnMain} onClick={send} disabled={busy}>
        {busy ? <Wait text="กำลังส่ง กรุณารอสักครู่…" /> : "อัปโหลดใบสอบสวน"}
      </button>
    </div>
  );
}

function Track({ item, onUpdate }: { item: Case; onUpdate: (c: Case) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      onUpdate(await (await request({ action: "track", code: item.code })).json());
    } catch (e) {
      setError(messageOf(e));
    }
    setBusy(false);
  }

  const category = item.categories.map((c) => (c === "อื่นๆ" ? `อื่นๆ: ${item.categoryOther}` : c));
  return (
    <Screen title="ติดตามสถานะ" heading={item.code} sub={`รหัสเคส ${item.id} · ${SUMMARY[item.status]}`} cover>
      {error && <Alert>{error}</Alert>}
      <ol>
        <Step n={1} title="ยื่นคำร้อง" item={item}>
          <ul className="mt-2 space-y-1">
            {category.map((c) => (
              <li key={c} className="flex items-start gap-2.5">
                <span className="mt-1.5 size-3.5 shrink-0 rounded-full border-[3px] border-main" aria-hidden />
                <span className="min-w-0 break-words">{c}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-sm break-words text-muted">
            พนักงาน: {item.employee} · แผนก: {item.dept}
          </p>
          <p className="mt-1 text-sm break-words whitespace-pre-wrap">{item.detail}</p>
          {item.complaintFile && <FileButton code={item.code} kind="complaint" name={item.complaintFile.name} version={item.complaintFile.at} />}
          {item.status === "FIX" && (
            <button type="button" className={`${btnMain} mt-3`} onClick={() => go("fix")}>
              แก้ไขข้อมูล
            </button>
          )}
        </Step>
        <Step n={2} title="HR ตรวจสอบ" item={item} />
        <Step n={3} title="HR อนุมัติออกใบสอบสวน" item={item}>
          {item.stepDates[3] && (
            <FileButton code={item.code} kind="form" name="ใบสอบสวน.pdf" label="ดาวน์โหลดแบบฟอร์มใบสอบสวน" version={item.stepDates[3]} download />
          )}
        </Step>
        <Step n={4} title="รับทราบและตอบกลับ" item={item}>
          {item.status === "REPLY" && (
            <>
              <p className="mt-1 text-sm">ปริ้นแบบฟอร์มจากขั้นที่ 3 กรอกให้ครบ แล้วอัปโหลดกลับ</p>
              <ReplyUpload item={item} onUpdate={onUpdate} />
            </>
          )}
          {item.replyFile && item.status !== "REPLY" && (
            <FileButton code={item.code} kind="reply" name={item.replyFile.name} version={item.replyFile.at} />
          )}
        </Step>
        <Step n={5} title="เสร็จสิ้น" item={item} last />
      </ol>
      <button type="button" className={btnLine} onClick={refresh} disabled={busy}>
        {busy ? <Wait text="กำลังโหลด…" /> : "โหลดสถานะล่าสุด"}
      </button>
    </Screen>
  );
}

/* ---------- หน้าแรก ---------- */

function Home({ onFound }: { onFound: (c: Case) => void }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { page, card } = usePullCard(true, 20);

  async function search(e: { preventDefault(): void }) {
    e.preventDefault();
    if (busy) return;
    if (!code.trim()) return setError("กรุณากรอกเลขเคส");
    setBusy(true);
    setError("");
    try {
      onFound(await (await request({ action: "track", code })).json());
      setCode("");
      go("track");
    } catch (err) {
      setError(messageOf(err));
    }
    setBusy(false);
  }

  return (
    // ภาพย่อขยายตามที่ว่าง หน้าจึงพอดีจอโดยไม่ต้องเลื่อน
    <div ref={page} className="flex min-h-dvh flex-col bg-main overflow-clip">
      <header className="flex flex-1 flex-col items-center px-6 pt-[clamp(1rem,5dvh,2.5rem)] pb-4 text-center text-white">
        <h1 className="text-3xl">
          <Brand />
        </h1>
        <p>ระบบใบร้องเรียนและสอบสวน</p>
        <svg viewBox="0 0 230 230" className="my-auto max-h-48 min-h-0 w-48 flex-[1_1_0px] pt-4" aria-hidden>
          <circle cx="115" cy="115" r="112" fill="#fff" opacity=".07" />
          <circle cx="115" cy="115" r="88" fill="#fff" opacity=".1" />
          <rect x="72" y="52" width="86" height="118" rx="12" fill="#fff" />
          <rect x="86" y="72" width="40" height="8" rx="4" className="fill-main" />
          <g fill="#CFE6D9">
            <rect x="86" y="92" width="58" height="6" rx="3" />
            <rect x="86" y="106" width="58" height="6" rx="3" />
            <rect x="86" y="120" width="36" height="6" rx="3" />
          </g>
          <circle cx="154" cy="158" r="25" className="fill-mint" />
          <path d="M143 158l8 8 15-16" fill="none" className="stroke-deep" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </header>
      <main ref={card} className="rounded-t-[28px] bg-white px-6 -mb-6 pt-7 pb-10">
        <div className="mx-auto max-w-md">
          <a href={FORM_URL} download className={btnLine}>
            1. ดาวน์โหลดแบบฟอร์ม (PDF)
          </a>
          <p className="mt-1.5 mb-4 text-center text-sm text-muted">ปริ้นไปเขียนให้เรียบร้อย แล้วสแกนเป็น PDF</p>
          <button type="button" className={btnMain} onClick={() => go("form")}>
            2. ขอออกใบร้องเรียน
          </button>
          <form onSubmit={search} className="mt-6" noValidate>
            <Field id="track-code" label="ติดตามสถานะด้วยเลขเคส" error={error}>
              <div className="flex gap-2">
                <CodeInput
                  id="track-code"
                  value={code}
                  error={error}
                  onChange={(v) => {
                    setCode(v);
                    setError("");
                  }}
                />
                <button className={`${btnMain} w-auto! shrink-0`} disabled={busy}>
                  {busy ? <Wait text="รอสักครู่" /> : "ค้นหา"}
                </button>
              </div>
            </Field>
          </form>
          <p className="text-center text-sm text-muted">ลืมเลขเคส? ติดต่อ HR</p>
        </div>
      </main>
    </div>
  );
}

function Done({ result, onTrack }: { result: { id: string; code: string }; onTrack: () => Promise<void> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const codeEl = useRef<HTMLParagraphElement>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(result.code);
      setNote("คัดลอกแล้ว");
    } catch {
      // เบราว์เซอร์ไม่ให้คัดลอกเอง ให้เลือกข้อความไว้แทน
      const range = document.createRange();
      range.selectNodeContents(codeEl.current!);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      setNote("เลือกเลขเคสให้แล้ว กดค้างเพื่อคัดลอก");
    }
  }

  return (
    <Screen title="ขอออกใบร้องเรียน" heading="ส่งคำร้องเรียบร้อยแล้ว" sub={`รหัสเคส ${result.id}`}>
      <div className="rounded-3xl bg-soft px-5 py-7 text-center">
        <p className="text-sm">เลขเคสของคุณ</p>
        <p ref={codeEl} className="text-3xl font-semibold tracking-wide text-main">
          {result.code}
        </p>
      </div>
      <p className="my-5 text-center text-sm text-muted">
        เก็บเลขนี้ไว้ติดตามสถานะ ใครมีเลขนี้จะเปิดดูเคสได้ จึงไม่ควรส่งต่อให้ผู้อื่น
        <br />
        ระบบส่งเลขเคสไปที่อีเมลของคุณด้วย
      </p>
      <div className="space-y-3">
        <button type="button" className={btnLine} onClick={copy}>
          คัดลอกเลขเคส
        </button>
        <p role="status" className="text-center text-sm text-main empty:hidden">
          {note}
        </p>
        <button
          type="button"
          className={btnMain}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onTrack();
            } catch (e) {
              setNote(messageOf(e));
              setBusy(false);
            }
          }}
        >
          {busy ? <Wait text="กำลังโหลด…" /> : "ติดตามสถานะ"}
        </button>
      </div>
    </Screen>
  );
}

/* ---------- หน้าเว็บ ---------- */

export default function Page() {
  const view = useHash();
  const [categories, setCategories] = useState<string[]>([]);
  const [loadError, setLoadError] = useState("");
  const [item, setItem] = useState<Case | null>(null);
  const [result, setResult] = useState<{ id: string; code: string } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    fetch("/api")
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        if (alive) {
          setCategories(data.categories);
          setLoadError("");
        }
      })
      .catch(() => alive && setLoadError("โหลดรายการประเภทความผิดไม่ได้"));
    return () => {
      alive = false;
    };
  }, [attempt]);

  // ฟอร์มยังอยู่ในหน้าเสมอ (แค่ซ่อน) ข้อมูลที่กรอกจึงไม่หายเมื่อกดย้อนกลับ
  const showForm = view === "form";
  const showDone = view === "done" && result;
  const showTrack = view === "track" && item;
  const showFix = view === "fix" && item?.status === "FIX";

  // เปลี่ยนหน้าแล้วกรอบขาวเลื่อนขึ้นมา ยกเว้นตอนเปิดเว็บครั้งแรก
  const screen = showForm ? "form" : showDone ? "done" : showTrack ? "track" : showFix ? "fix" : "home";
  const lastScreen = useRef(screen);
  useLayoutEffect(() => {
    if (lastScreen.current === screen) return;
    lastScreen.current = screen;
    window.scrollTo(0, 0);
    slideCard(visibleCard("main"), "up");
  }, [screen]);

  return (
    <>
      <div hidden={!showForm}>
        <Screen title="ขอออกใบร้องเรียน" heading="รายละเอียดคำร้อง" sub="กรุณากรอกข้อมูลให้ครบถ้วน">
          {loadError && (
            <Alert>
              {loadError}{" "}
              <button type="button" className="min-h-12 font-medium underline" onClick={() => setAttempt((n) => n + 1)}>
                ลองใหม่
              </button>
            </Alert>
          )}
          <ComplaintForm
            categories={categories}
            onDone={async (res) => {
              setResult(await res.json());
              go("done");
            }}
          />
        </Screen>
      </div>
      {showDone && (
        <Done
          result={result}
          onTrack={async () => {
            setItem(await (await request({ action: "track", code: result.code })).json());
            go("track");
          }}
        />
      )}
      {showTrack && <Track key={item.id + item.status} item={item} onUpdate={setItem} />}
      {showFix && (
        <Screen title="แก้ไขข้อมูล" heading={`แก้ไขเคส ${item.id}`} sub="แก้แล้วส่งใหม่ด้วยเลขเคสเดิม">
          {item.notice && (
            <div className="mb-5 rounded-2xl border border-gold bg-[#FFF8E3] px-4 py-3 text-sm">
              <p className="font-medium">{item.notice.kind}</p>
              <p className="break-words whitespace-pre-wrap">{item.notice.reason}</p>
            </div>
          )}
          <ComplaintForm
            categories={categories}
            editing={item}
            onDone={async (res) => {
              setItem(await res.json());
              go("track");
            }}
          />
        </Screen>
      )}
      {!showForm && !showDone && !showTrack && !showFix && <Home onFound={setItem} />}
    </>
  );
}
