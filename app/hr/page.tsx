"use client";

import type { PDFDocumentProxy } from "pdfjs-dist";
import { type ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";

/* ---------- ข้อมูลและการเรียกหลังบ้าน ---------- */

type FileInfo = { v: number; name: string; size: number; at: string };
type Status = "REVIEW" | "APPROVAL" | "REPLY" | "FINAL" | "DONE" | "FIX" | "REJECTED" | "CANCELLED";
type Case = {
  id: string;
  code: string;
  status: Status;
  endedStep: number | null;
  name: string;
  email: string;
  employee: string;
  dept: string;
  categories: string[];
  categoryOther: string;
  detail: string;
  refId: string | null;
  notice: { kind: string; reason: string; at: string } | null;
  createdAt: string;
  updatedAt: string;
  complaintFiles: FileInfo[];
  replyFiles: FileInfo[];
  history: { at: string; by: string; action: string; reason: string }[];
};
type State = {
  email: string;
  cases: Case[];
  forms: { kind: "complaint" | "investigation"; name: string; sample: boolean; at: string }[];
  outbox: { at: string; to: string; subject: string; body: string }[];
  rejectReasons: string[];
  sheetUrl: string | null;
};

class ApiError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

async function request(data: Record<string, unknown>, file?: File): Promise<Response> {
  let res: Response;
  try {
    if (file) {
      const form = new FormData();
      for (const [k, v] of Object.entries(data)) form.set(k, String(v));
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
    throw new ApiError("เชื่อมต่อไม่ได้ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่");
  }
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    if (res.status === 413 && !err?.field) throw new ApiError("เว็บรับไฟล์นี้ไม่ได้เพราะใหญ่เกินไป กรุณาย่อไฟล์ให้เล็กกว่า 4 MB", 413);
    throw new ApiError(err?.error ?? "ระบบขัดข้อง กรุณาลองใหม่อีกครั้ง", res.status);
  }
  return res;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : "เกิดข้อผิดพลาด กรุณาลองใหม่");
const formatDate = (iso: string) =>
  new Intl.DateTimeFormat("th-TH", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Bangkok" }).format(new Date(iso));

/* ---------- สถานะและปุ่มที่ใช้ได้ในแต่ละขั้น ---------- */

const STATUS: Record<Status, { label: string; step: string; tag: string; group: "hr" | "boss" | "ended" }> = {
  REVIEW: { label: "รอตรวจสอบ", step: "ขั้นที่ 2: HR ตรวจสอบ", tag: "bg-soft text-main", group: "hr" },
  APPROVAL: { label: "รออนุมัติ", step: "ขั้นที่ 3: HR อนุมัติออกใบสอบสวน", tag: "bg-soft text-main", group: "hr" },
  FINAL: { label: "รอตรวจเอกสาร", step: "ขั้นที่ 5: ตรวจใบสอบสวนที่ส่งกลับ", tag: "bg-soft text-main", group: "hr" },
  FIX: { label: "รอหัวหน้าแก้ไข", step: "ขั้นที่ 1: รอหัวหน้าแก้ไขข้อมูล", tag: "bg-gold text-deep", group: "boss" },
  REPLY: { label: "รอหัวหน้าส่งกลับ", step: "ขั้นที่ 4: รอหัวหน้าส่งใบสอบสวน", tag: "bg-gold text-deep", group: "boss" },
  DONE: { label: "เสร็จสิ้น", step: "ปิดเคสเรียบร้อยแล้ว", tag: "bg-main text-white", group: "ended" },
  REJECTED: { label: "ปฏิเสธ", step: "จบเคส: ปฏิเสธ", tag: "bg-[#FBE9E7] text-bad", group: "ended" },
  CANCELLED: { label: "ยกเลิก", step: "จบเคส: ยกเลิก", tag: "bg-[#ECEEED] text-off", group: "ended" },
};

type Action = {
  do: string;
  label: string;
  style: "main" | "line" | "bad";
  title: string;
  info: string;
  reason?: boolean;
  confirm: string;
};
const A = {
  pass: { do: "pass", label: "ผ่าน", style: "main", title: "ผ่านการตรวจสอบ", info: "เคสจะไปขั้นที่ 3 รออนุมัติ", confirm: "ยืนยันว่าผ่าน" },
  approve: { do: "approve", label: "อนุมัติ", style: "main", title: "อนุมัติออกใบสอบสวน", info: "หัวหน้าจะดาวน์โหลดใบสอบสวนได้ และได้รับเมลแจ้ง", confirm: "ยืนยันอนุมัติ" },
  askInfo: { do: "askInfo", label: "ขอข้อมูลเพิ่ม", style: "line", title: "ขอข้อมูลเพิ่ม", info: "เคสกลับไปขั้นที่ 1 ให้หัวหน้าแก้แล้วส่งใหม่ จากนั้นเริ่มตรวจที่ขั้น 2", reason: true, confirm: "ส่งกลับให้หัวหน้า" },
  reject: { do: "reject", label: "ปฏิเสธ", style: "bad", title: "ปฏิเสธคำร้อง", info: "เคสจะจบทันที หัวหน้าแก้ไขต่อไม่ได้ และจะเห็นเหตุผลนี้", reason: true, confirm: "ยืนยันปฏิเสธ" },
  close: { do: "close", label: "ปิดเคส", style: "main", title: "ปิดเคส", info: "ยืนยันว่าเอกสารถูกต้องครบถ้วน สถานะจะเป็นเสร็จสิ้น", confirm: "ยืนยันปิดเคส" },
  askFix: { do: "askFix", label: "ขอแก้ไขเอกสาร", style: "line", title: "ขอแก้ไขเอกสาร", info: "เคสกลับไปขั้นที่ 4 ให้หัวหน้าอัปโหลดใบสอบสวนใหม่", reason: true, confirm: "ส่งกลับให้หัวหน้า" },
  cancel: { do: "cancel", label: "ยกเลิกเคส", style: "bad", title: "ยกเลิกเคส", info: "เคสจะจบทันทีและเปิดกลับไม่ได้ หัวหน้าจะเห็นเหตุผลนี้", reason: true, confirm: "ยืนยันยกเลิกเคส" },
  reopen: { do: "reopen", label: "เปิดเคสกลับ", style: "line", title: "เปิดเคสกลับ", info: "เคสกลับไปขั้นที่ถูกปฏิเสธ", reason: true, confirm: "ยืนยันเปิดเคสกลับ" },
  resend: { do: "resend", label: "ส่งเลขเคสอีกครั้ง", style: "line", title: "ส่งเลขเคสอีกครั้ง", info: "ส่งไปที่อีเมลที่บันทึกในเคสเท่านั้น", reason: true, confirm: "ส่งเลขเคส" },
  newCode: { do: "newCode", label: "ออกเลขใหม่", style: "line", title: "ออกเลขเคสใหม่", info: "เลขเดิมใช้ไม่ได้ทันที เลขใหม่ส่งไปที่อีเมลในเคส", reason: true, confirm: "ออกเลขใหม่" },
  owner: { do: "owner", label: "แก้ผู้ดูแลเคส", style: "line", title: "แก้ผู้ดูแลเคสและอีเมล", info: "ยืนยันตัวตนหัวหน้าก่อนแก้ ระบบจะส่งเลขเคสไปที่อีเมลใหม่", reason: true, confirm: "บันทึก" },
} satisfies Record<string, Action>;

const STEP_ACTIONS: Record<Status, Action[]> = {
  REVIEW: [A.pass, A.askInfo, A.reject],
  APPROVAL: [A.approve, A.askInfo, A.reject],
  FINAL: [A.close, A.askFix],
  FIX: [A.cancel],
  REPLY: [A.cancel],
  REJECTED: [A.reopen],
  DONE: [],
  CANCELLED: [],
};

/* ---------- ชิ้นส่วนหน้าจอ ---------- */

const btn = "inline-flex min-h-12 items-center justify-center rounded-full px-5 text-center font-medium transition-colors disabled:opacity-60";
const STYLE = {
  main: `${btn} bg-main text-white hover:bg-deep`,
  line: `${btn} border-[1.5px] border-main bg-white text-main hover:bg-soft`,
  bad: `${btn} border-[1.5px] border-bad bg-white text-bad hover:bg-[#FBE9E7]`,
};
const input = "block min-h-12 w-full rounded-2xl border border-edge bg-white px-4 py-2.5 text-base text-ink placeholder:text-muted";

// วงหมุนพร้อมข้อความ ใช้ในปุ่มระหว่างรอ
const Wait = ({ text }: { text: string }) => (
  <span className="inline-flex items-center justify-center gap-2">
    <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
    {text}
  </span>
);

const Tag = ({ status }: { status: Status }) => (
  <span className={`shrink-0 rounded-full px-3 py-0.5 text-sm ${STATUS[status].tag}`}>{STATUS[status].label}</span>
);

function Label({ text, children }: { text: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block font-medium">{text}</span>
      {children}
    </label>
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

function FileRow({ data, name, note }: { data: Record<string, unknown>; name: string; note: string }) {
  const [viewing, setViewing] = useState(false);
  const load = async () => (await request({ action: "hrFile", ...data })).blob();

  function open() {
    pushPdfHistory();
    setViewing(true);
  }

  return (
    <div>
      <button type="button" onClick={open} className="flex w-full items-center gap-3 rounded-2xl border border-line p-2.5 text-left hover:bg-soft">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-soft text-xs font-semibold text-main">PDF</span>
        <span className="min-w-0 flex-1">
          <span className="block font-medium break-words text-main">{name}</span>
          <span className="block text-sm text-muted">{note}</span>
        </span>
        <span className="shrink-0 text-sm text-main underline">เปิดดู</span>
      </button>
      {viewing && <PdfViewer name={name} load={load} onClose={() => setViewing(false)} />}
    </div>
  );
}

/* ---------- หน้าต่างยืนยัน ---------- */

function ActionDialog({ action, item, rejectReasons, onClose, onDone, onExpired }: { action: Action; item: Case; rejectReasons: string[]; onClose: () => void; onDone: (s: State, message: string) => void; onExpired: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  async function send(form: FormData) {
    const data = Object.fromEntries(form) as Record<string, unknown>;
    if (action.do === "owner") data.renew = form.get("renew") === "on";
    setBusy(true);
    setError("");
    try {
      const res = await request({ ...data, action: "hrAction", id: item.id, do: action.do });
      onDone(await res.json(), `${action.title}: เคส ${item.id} เรียบร้อยแล้ว`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return onExpired();
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onCancel={(e) => busy && e.preventDefault()}
      aria-labelledby="dialog-title"
      className="m-auto w-[min(32rem,calc(100%-2rem))] rounded-3xl bg-white p-6 text-ink backdrop:bg-black/50"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) send(new FormData(e.currentTarget));
        }}
        className="space-y-4"
      >
        <div>
          <h2 id="dialog-title" className="text-xl font-semibold text-main">
            {action.title}
          </h2>
          <p className="text-sm text-muted">
            เคส {item.id} · {action.info}
          </p>
        </div>
        {action.do === "owner" && (
          <>
            <Label text="ชื่อหัวหน้า">
              <input name="name" defaultValue={item.name} required maxLength={200} className={input} />
            </Label>
            <Label text="อีเมล">
              <input name="email" type="email" defaultValue={item.email} required maxLength={254} className={input} />
            </Label>
            <label className="flex min-h-12 items-center gap-3">
              <input name="renew" type="checkbox" className="size-5 shrink-0 accent-main" />
              <span>ออกเลขเคสใหม่ด้วย (เลือกเมื่อเปลี่ยนเป็นหัวหน้าคนใหม่)</span>
            </label>
          </>
        )}
        {action.do === "reject" && (
          <Label text="เหตุผลที่ปฏิเสธ">
            <select name="reasonType" required defaultValue="" className={input}>
              <option value="" disabled>
                เลือกเหตุผล
              </option>
              {rejectReasons.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </Label>
        )}
        {action.reason && (
          <Label text={action.do === "reject" ? "คำอธิบายถึงหัวหน้า" : ["askInfo", "askFix", "cancel"].includes(action.do) ? "เหตุผล (หัวหน้าจะเห็นข้อความนี้)" : "เหตุผล (บันทึกในประวัติ)"}>
            <textarea name="reason" required rows={3} maxLength={2000} className={`${input} field-sizing-content max-h-60 min-h-24`} />
          </Label>
        )}
        {error && (
          <p role="alert" className="rounded-2xl border border-bad bg-[#FBE9E7] px-4 py-3 text-sm text-bad">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          <button className={`${action.style === "bad" ? `${btn} bg-bad text-white hover:opacity-90` : STYLE.main} flex-1`} disabled={busy}>
            {busy ? <Wait text="กำลังบันทึก…" /> : action.confirm}
          </button>
          <button type="button" className={`${STYLE.line} flex-1`} disabled={busy} onClick={() => ref.current?.close()}>
            กลับ
          </button>
        </div>
      </form>
    </dialog>
  );
}

/* ---------- ประวัติแบบ 5 ขั้น ---------- */

type Event = Case["history"][number];
const STEPS = ["ยื่นคำร้อง", "HR ตรวจสอบ", "HR อนุมัติออกใบสอบสวน", "รับทราบและตอบกลับ", "เสร็จสิ้น"];
const CURRENT: Record<Exclude<Status, "REJECTED" | "CANCELLED">, number> = { FIX: 1, REVIEW: 2, APPROVAL: 3, REPLY: 4, FINAL: 5, DONE: 6 };
// การกระทำที่ทำให้เคสย้ายขั้น: เกิดที่ขั้นไหน (0 = ขั้นที่เคสอยู่ตอนนั้น) และไปขั้นไหนต่อ
const MOVES: Record<string, [at: number, next: number]> = {
  "ยื่นคำร้อง": [1, 2],
  "ส่งข้อมูลที่แก้ไขแล้ว": [1, 2],
  "ผ่านการตรวจสอบ": [2, 3],
  "อนุมัติออกใบสอบสวน": [3, 4],
  "ส่งใบสอบสวนกลับ": [4, 5],
  "ขอแก้ไขเอกสาร": [5, 4],
  "ขอข้อมูลเพิ่ม": [0, 1],
};

function groupBySteps(history: Event[]): Event[][] {
  const groups: Event[][] = STEPS.map(() => []);
  let step = 1;
  // หลังบ้านส่งมาใหม่สุดก่อน จึงกลับเป็นเก่าไปใหม่
  for (const h of [...history].reverse()) {
    const [at, next] = MOVES[h.action] ?? [0, 0];
    groups[(at || step) - 1].push(h);
    step = next || step;
  }
  return groups;
}

function Timeline({ item }: { item: Case }) {
  const groups = groupBySteps(item.history);
  const ended = item.status === "REJECTED" || item.status === "CANCELLED";
  const current = item.status === "REJECTED" || item.status === "CANCELLED" ? (item.endedStep ?? 1) : CURRENT[item.status];
  return (
    <ol className="pt-2">
      {STEPS.map((title, i) => {
        const n = i + 1;
        const done = n < current;
        const active = n === current;
        const [dot, mark, word] = done
          ? ["bg-main text-white", "✓", "เสร็จแล้ว"]
          : active && item.status === "REJECTED"
            ? ["bg-bad text-white", "✕", "ปฏิเสธ"]
            : active && item.status === "CANCELLED"
              ? ["bg-off text-white", "–", "ยกเลิก"]
              : active && (item.status === "FIX" || item.status === "REPLY")
                ? ["bg-gold text-deep", "!", "รอหัวหน้าดำเนินการ"]
                : active
                  ? ["border-2 border-main bg-white text-main", n, "รอ HR ดำเนินการ"]
                  : [ended ? "bg-[#ECEEED] text-off" : "bg-soft text-main", n, "ยังไม่ถึงขั้นนี้"];
        return (
          <li key={title} className="relative pb-6 pl-14" aria-current={active ? "step" : undefined}>
            {n < STEPS.length && <span className={`absolute top-10 bottom-0 left-[19px] w-0.5 ${done ? "bg-main" : "bg-line"}`} aria-hidden />}
            <span className={`absolute top-0 left-0 grid size-10 place-items-center rounded-full font-semibold ${dot}`} aria-hidden>
              {mark}
            </span>
            <h3 className="pt-1.5 font-semibold text-main">{title}</h3>
            <p className="text-sm text-muted">{word}</p>
            {groups[i].length > 0 && (
              <ul className="mt-2 space-y-2">
                {groups[i].map((h, k) => (
                  <li key={k} className="rounded-2xl border border-line px-4 py-2.5 text-sm">
                    <p className="font-medium">{h.action}</p>
                    {h.reason && <p className="break-words whitespace-pre-wrap">{h.reason}</p>}
                    <p className="break-words text-muted">
                      {h.by} · {formatDate(h.at)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/* ---------- รายละเอียดเคส ---------- */

function Detail({ item, onAction, onBack }: { item: Case; onAction: (a: Action) => void; onBack: () => void }) {
  const rows: [string, string][] = [
    ["หัวหน้า", item.name],
    ["อีเมล", item.email],
    ["พนักงาน", item.employee],
    ["แผนก", item.dept],
    ["ประเภท", item.categories.map((c) => (c === "อื่นๆ" ? `อื่นๆ: ${item.categoryOther}` : c)).join(", ")],
    ["ยื่นเมื่อ", formatDate(item.createdAt)],
    ...(item.refId ? ([["อ้างอิงเคสเดิม", item.refId]] as [string, string][]) : []),
    ["รายละเอียด", item.detail],
  ];
  return (
    <article className="appear rounded-3xl border border-line p-5">
      <button type="button" onClick={onBack} className="mb-2 min-h-12 text-main underline lg:hidden">
        ‹ กลับไปรายการเคส
      </button>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-xl font-semibold text-main">เคส {item.id}</h2>
          <p className="text-sm">
            <span className="text-muted">เลขเคส</span> {item.code}
          </p>
          <p className="text-sm text-muted">{STATUS[item.status].step}</p>
        </div>
        <Tag status={item.status} />
      </div>
      {item.notice && (
        <div className="mt-3 rounded-2xl border border-edge bg-[#F4FAF6] px-4 py-3 text-sm">
          <p className="font-medium">
            {item.notice.kind} · {formatDate(item.notice.at)}
          </p>
          <p className="break-words whitespace-pre-wrap">{item.notice.reason}</p>
        </div>
      )}
      <dl className="my-4 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted">{k}</dt>
            <dd className="break-words whitespace-pre-wrap">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2">
        {[...item.complaintFiles].reverse().map((f) => (
          <FileRow key={`c${f.v}`} data={{ id: item.id, kind: "complaint", v: f.v }} name={f.name} note={`ใบร้องเรียน v${f.v} · ${formatDate(f.at)}`} />
        ))}
        {[...item.replyFiles].reverse().map((f) => (
          <FileRow key={`r${f.v}`} data={{ id: item.id, kind: "reply", v: f.v }} name={f.name} note={`ใบสอบสวนที่กรอกแล้ว v${f.v} · ${formatDate(f.at)}`} />
        ))}
      </div>
      {STEP_ACTIONS[item.status].length > 0 && (
        <div className="mt-5 flex flex-wrap gap-3">
          {STEP_ACTIONS[item.status].map((a) => (
            <button key={a.do} type="button" className={`${STYLE[a.style]} flex-1 whitespace-nowrap`} onClick={() => onAction(a)}>
              {a.label}
            </button>
          ))}
        </div>
      )}
      <details className="mt-5 border-t border-line pt-2">
        <summary className="flex min-h-12 items-center font-medium text-main">▾ เลขเคสและผู้ดูแล</summary>
        <div className="flex flex-wrap gap-3 pb-2">
          {[A.resend, A.newCode, A.owner].map((a) => (
            <button key={a.do} type="button" className={STYLE.line} onClick={() => onAction(a)}>
              {a.label}
            </button>
          ))}
        </div>
      </details>
      <details className="border-t border-line pt-2" open>
        <summary className="flex min-h-12 items-center font-medium text-main">▾ ประวัติ ({item.history.length})</summary>
        <Timeline item={item} />
      </details>
    </article>
  );
}

/* ---------- แท็บแบบฟอร์มและเมลจำลอง ---------- */

function Forms({ state, onDone, onExpired }: { state: State; onDone: (s: State, message: string) => void; onExpired: () => void }) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function upload(kind: string, name: string, file: File) {
    setError("");
    if (file.size > 10 * 1024 * 1024) return setError("ไฟล์ใหญ่เกิน 10 MB");
    setBusy(kind);
    try {
      onDone(await (await request({ action: "hrUploadForm", kind }, file)).json(), `เปลี่ยนแบบฟอร์ม${name}เรียบร้อยแล้ว`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return onExpired();
      setError(messageOf(e));
    }
    setBusy("");
  }

  return (
    <div className="appear mx-auto max-w-2xl space-y-4">
      <p className="text-sm text-muted">เคสที่อนุมัติไปแล้วยังใช้ใบสอบสวนเวอร์ชันเดิมตอนที่อนุมัติ</p>
      {error && (
        <p role="alert" className="rounded-2xl border border-bad bg-[#FBE9E7] px-4 py-3 text-sm text-bad">
          {error}
        </p>
      )}
      {state.forms.map((f) => (
        <section key={f.kind} className="space-y-3 rounded-3xl border border-line p-5">
          <h2 className="text-lg font-semibold text-main">{f.name}</h2>
          <p className="text-sm text-muted">{f.kind === "complaint" ? "หัวหน้าดาวน์โหลดจากหน้าแรก" : "หัวหน้าดาวน์โหลดได้หลัง HR อนุมัติ (ขั้นที่ 3)"}</p>
          {f.sample && <p className="rounded-2xl border border-gold bg-[#FFF8E3] px-4 py-2 text-sm">ตอนนี้เป็นไฟล์ตัวอย่าง กรุณาอัปโหลดแบบฟอร์มจริง</p>}
          <FileRow data={{ kind: `${f.kind}Form` }} name={`${f.name}.pdf`} note={`ใช้ตั้งแต่ ${formatDate(f.at)}`} />
          <label className={`${STYLE.line} w-full cursor-pointer focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-gold`}>
            {busy === f.kind ? <Wait text="กำลังอัปโหลด…" /> : "เปลี่ยนไฟล์ PDF"}
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="sr-only"
              disabled={!!busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) upload(f.kind, f.name, file);
              }}
            />
          </label>
        </section>
      ))}
    </div>
  );
}

function Outbox({ state }: { state: State }) {
  return (
    <div className="appear mx-auto max-w-2xl space-y-3">
      <p className="rounded-2xl border border-gold bg-[#FFF8E3] px-4 py-3 text-sm">
        เวอร์ชันทดลองไม่ส่งเมลจริง หน้านี้แสดงเมลที่ระบบจะส่ง และจะเอาออกเมื่อเชื่อม Gmail
      </p>
      {state.outbox.length === 0 && <p className="py-8 text-center text-muted">ยังไม่มีเมล</p>}
      {state.outbox.map((m, i) => (
        <section key={i} className="rounded-2xl border border-line p-4">
          <h2 className="font-medium break-words text-main">{m.subject}</h2>
          <p className="text-sm break-words text-muted">
            ถึง {m.to} · {formatDate(m.at)}
          </p>
          <p className="mt-2 break-words whitespace-pre-wrap">{m.body}</p>
        </section>
      ))}
    </div>
  );
}

/* ---------- เข้าสู่ระบบ (จำลอง) ---------- */

function Login({ note, onLogin }: { note: string; onLogin: (s: State) => void }) {
  // null = ต้องใช้รหัสผ่าน, รายการอีเมล = เลือกได้เลยตอนพัฒนาในเครื่อง
  const [emails, setEmails] = useState<string[] | null>();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    request({ action: "hrDemoAccounts" })
      .then((r) => r.json())
      .then((d) => setEmails(d.emails))
      .catch((e) => setError(messageOf(e)));
  }, []);

  async function login(as: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      onLogin(await (await request({ action: "hrLogin", email: as, password })).json());
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh place-items-center bg-main px-5 py-10">
      <main className="appear w-full max-w-md rounded-3xl bg-white p-7 text-center">
        <h1 className="text-2xl font-semibold text-main">HR Case Center</h1>
        <p className="mb-5 text-muted">เข้าสู่ระบบสำหรับ HR</p>
        {(error || note) && (
          <p role="alert" className="mb-4 text-sm text-bad">
            {error || note}
          </p>
        )}
        {emails === null && (
          <form
            className="space-y-4 text-left"
            onSubmit={(e) => {
              e.preventDefault();
              void login(email);
            }}
          >
            <Label text="อีเมล HR">
              <input type="email" className={input} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" autoCapitalize="none" required />
            </Label>
            <Label text="รหัสผ่าน">
              <input type="password" className={input} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </Label>
            <button type="submit" className={`${STYLE.main} w-full`} disabled={busy}>
              {busy ? <Wait text="กำลังเข้าสู่ระบบ…" /> : "เข้าสู่ระบบ"}
            </button>
          </form>
        )}
        {emails && (
          <>
            <p className="mb-5 rounded-2xl border border-gold bg-[#FFF8E3] px-4 py-3 text-left text-sm">
              โหมดพัฒนาในเครื่อง: เลือกบัญชีเพื่อเข้าได้เลยโดยไม่มีรหัสผ่าน ห้ามใส่ข้อมูลเคสจริง
            </p>
            <div className="space-y-3">
              {emails.map((e) => (
                <button key={e} type="button" className={`${STYLE.line} w-full`} disabled={busy} onClick={() => login(e)}>
                  {e}
                </button>
              ))}
            </div>
          </>
        )}
      </main>
    </div>
  );
}

/* ---------- หน้าเว็บ ---------- */

const FILTERS = [
  ["hr", "รอ HR"],
  ["all", "ทั้งหมด"],
  ["boss", "รอหัวหน้า"],
  ["ended", "จบแล้ว"],
] as const;
const TABS = [
  ["cases", "รายการเคส"],
  ["forms", "แบบฟอร์ม"],
  ["outbox", "เมลจำลอง"],
] as const;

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

export default function HrPage() {
  const [state, setState] = useState<State | null>(null);
  const [ready, setReady] = useState(false);
  const [loginNote, setLoginNote] = useState("");
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null);
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("cases");
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("hr");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [action, setAction] = useState<Action | null>(null);
  const inside = ready && state !== null;
  const { page, card } = usePullCard(inside);

  // เข้าหน้า HR แล้วกรอบขาวเลื่อนขึ้นมา
  useLayoutEffect(() => {
    if (inside) slideCard(card.current, "up");
  }, [inside, card]);

  const expired = useCallback(() => {
    setState(null);
    setAction(null);
    setLoginNote("หมดเวลาเข้าใช้งาน กรุณาเข้าสู่ระบบอีกครั้ง");
  }, []);

  // โหลดตอนเปิดหน้า และโหลดใหม่เมื่อกลับมาที่หน้านี้
  useEffect(() => {
    let signedIn = false;
    const load = () =>
      request({ action: "hrState" })
        .then((r) => r.json())
        .then((s: State) => {
          signedIn = true;
          setState(s);
        })
        .catch((e) => {
          if (e instanceof ApiError && e.status === 401) {
            if (signedIn) expired();
          } else setMessage({ text: messageOf(e), bad: true });
        })
        .finally(() => setReady(true));
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    load();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [expired]);

  const done = (s: State, text: string) => {
    setState(s);
    setAction(null);
    setMessage({ text });
  };

  if (!ready) return <p className="grid min-h-dvh place-items-center text-muted"><Wait text="กำลังโหลด…" /></p>;
  if (!state) {
    return (
      <Login
        note={loginNote || (message?.bad ? message.text : "")}
        onLogin={(s) => {
          setState(s);
          setMessage(null);
          setLoginNote("");
        }}
      />
    );
  }

  const q = query.trim().toLowerCase();
  const list = state.cases.filter(
    (c) =>
      (filter === "all" || STATUS[c.status].group === filter) &&
      [c.id, c.code, c.name, c.employee, c.dept, formatDate(c.createdAt)].some((v) => v.toLowerCase().includes(q)),
  );
  const item = state.cases.find((c) => c.id === selected);

  return (
    // -mb คือให้กรอบขาวยาวเลยขอบล่าง ดึงขึ้นแล้วจึงไม่เห็นพื้นเขียวข้างใต้
    // แถบเขียวอยู่กับที่ กรอบขาวเลื่อนขึ้นไปทับ
    <div ref={page} className="flex min-h-dvh flex-col overflow-clip bg-main">
      <header className="sticky top-0 mx-auto flex w-full max-w-7xl flex-wrap items-center gap-x-6 gap-y-1 px-5 py-3 text-white">
        <h1 className="text-xl font-semibold">
          HR <span className="text-mint">Case Center</span>
        </h1>
        <nav className="order-last flex w-full gap-1 md:order-none md:w-auto" aria-label="เมนู HR">
          {TABS.map(([key, label]) => (
            <button key={key} type="button" aria-current={tab === key ? "page" : undefined} onClick={() => setTab(key)} className={`min-h-12 rounded-full px-4 ${tab === key ? "bg-deep font-medium" : "hover:bg-deep/50"}`}>
              {label}
            </button>
          ))}
        </nav>
        {state.sheetUrl && (
          <a href={state.sheetUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-12 items-center text-sm underline">
            เปิด Google Sheets
          </a>
        )}
        <span className="ml-auto text-sm break-all">{state.email}</span>
        <button
          type="button"
          className="min-h-12 text-sm underline"
          onClick={async () => {
            try {
              await request({ action: "hrLogout" });
              if (slideCard(card.current, "down")) await new Promise((r) => setTimeout(r, FALL));
              setState(null);
              setSelected("");
            } catch (e) {
              setMessage({ text: messageOf(e), bad: true });
            }
          }}
        >
          ออกจากระบบ
        </button>
      </header>
      <main ref={card} className="relative z-10 -mb-20 flex-1 rounded-t-[28px] bg-white px-5 pt-6 pb-26 shadow-[0_-4px_16px_rgb(0_0_0/0.2)]">
        <div className="mx-auto max-w-7xl">
          <div role="status">
            {message && (
              <p key={message.text} className={`appear mb-4 flex items-center justify-between gap-3 rounded-2xl px-4 py-1 text-sm ${message.bad ? "bg-[#FBE9E7] text-bad" : "bg-soft text-deep"}`}>
                {message.text}
                <button type="button" className="min-h-12 shrink-0 px-2 underline" onClick={() => setMessage(null)}>
                  ปิด
                </button>
              </p>
            )}
          </div>
          {tab === "forms" && <Forms state={state} onDone={done} onExpired={expired} />}
          {tab === "outbox" && <Outbox state={state} />}
          {tab === "cases" && (
            <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
              <section aria-label="รายการเคส" className={item ? "hidden lg:block" : ""}>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="ค้นหาเคส"
                  placeholder="ค้นหารหัสหรือเลขเคส ชื่อหัวหน้า พนักงาน แผนก หรือวันที่"
                  className={`${input} rounded-full!`}
                />
                <div className="my-3 flex flex-wrap gap-2">
                  {FILTERS.map(([key, label]) => (
                    <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)} className={`min-h-12 rounded-full border px-4 text-sm ${filter === key ? "border-main bg-main text-white" : "border-edge text-main hover:bg-soft"}`}>
                      {label} ({key === "all" ? state.cases.length : state.cases.filter((c) => STATUS[c.status].group === key).length})
                    </button>
                  ))}
                </div>
                {list.length === 0 && <p className="py-10 text-center text-muted">{!state.cases.length ? "ยังไม่มีเคส" : q ? "ไม่พบเคสที่ตรงกับการค้นหา ลองเลือก \"ทั้งหมด\"" : "ไม่มีเคสในกลุ่มนี้"}</p>}
                <ul key={filter} className="appear space-y-2.5">
                  {list.map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        aria-current={c.id === selected ? "true" : undefined}
                        onClick={() => setSelected(c.id)}
                        className={`flex w-full items-center justify-between gap-3 rounded-2xl border-2 px-4 py-3 text-left ${c.id === selected ? "border-main bg-[#F4FAF6]" : "border-line hover:bg-soft"}`}
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium text-main">{c.name}</span>
                          <span className="block text-sm">{c.code}</span>
                          <span className="block truncate text-sm">{c.employee}</span>
                          <span className="block truncate text-sm text-muted">
                            {c.categories.join(", ")} · {c.dept}
                          </span>
                          <span className="block text-sm text-muted">ยื่นเมื่อ {formatDate(c.createdAt)}</span>
                        </span>
                        <Tag status={c.status} />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
              {item ? (
                <Detail key={item.id} item={item} onAction={setAction} onBack={() => setSelected("")} />
              ) : (
                <p className="hidden rounded-3xl border border-dashed border-edge p-10 text-center text-muted lg:block">เลือกเคสเพื่อดูรายละเอียด</p>
              )}
            </div>
          )}
        </div>
      </main>
      {action && item && <ActionDialog action={action} item={item} rejectReasons={state.rejectReasons} onClose={() => setAction(null)} onDone={done} onExpired={expired} />}
    </div>
  );
}
