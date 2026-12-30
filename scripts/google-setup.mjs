// เชื่อมบัญชี Google ของ HR และสร้าง Google Sheets ของระบบ
// ใช้: npm run google:setup (ต้องมี GOOGLE_CLIENT_ID และ GOOGLE_CLIENT_SECRET ใน .env.local ก่อน)
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { parseEnv } from "node:util";

const ENV = ".env.local";
const SCOPE = "https://www.googleapis.com/auth/drive.file"; // เห็นเฉพาะไฟล์ที่ระบบนี้สร้าง

const readEnv = () => {
  try {
    return readFileSync(ENV, "utf8");
  } catch {
    return "";
  }
};
const config = parseEnv(readEnv());
const stop = (message) => {
  console.error(`\n✕ ${message}\n`);
  process.exit(1);
};
if (!config.GOOGLE_CLIENT_ID?.trim() || !config.GOOGLE_CLIENT_SECRET?.trim()) {
  stop(`ยังไม่มี GOOGLE_CLIENT_ID หรือ GOOGLE_CLIENT_SECRET ในไฟล์ ${ENV}\n  ดูวิธีทำใน GOOGLE-SETUP.md`);
}

function saveEnv(values) {
  let text = readEnv();
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^${key}=.*$`, "m");
    text = pattern.test(text) ? text.replace(pattern, () => line) : `${text.replace(/\s*$/, "")}\n${line}\n`;
  }
  writeFileSync(ENV, text.trimStart());
}

const state = randomBytes(16).toString("hex");
const verifier = randomBytes(32).toString("base64url");
let redirectUri;

const code = await new Promise((resolve) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname !== "/" || url.searchParams.get("state") !== state) return res.writeHead(404).end();
    const got = url.searchParams.get("code");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
    res.end(`<h1>${got ? "เชื่อมบัญชีแล้ว" : "ยังไม่ได้อนุญาต"}</h1><p>ปิดหน้านี้แล้วกลับไปดูที่ terminal</p>`);
    server.close();
    if (!got) stop(`Google แจ้งว่า: ${url.searchParams.get("error") ?? "ไม่ได้รับอนุญาต"}`);
    resolve(got);
  });
  server.listen(0, "127.0.0.1", () => {
    redirectUri = `http://127.0.0.1:${server.address().port}`;
    const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: config.GOOGLE_CLIENT_ID.trim(),
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPE,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent select_account",
    })}`;
    console.log(`\nเปิดเบราว์เซอร์ให้ล็อกอินด้วยบัญชี HR ถ้าไม่เปิดเอง ให้คัดลอกลิงก์นี้ไปเปิด:\n\n${url}\n`);
    if (!process.argv.includes("--no-open") && process.platform === "win32") {
      spawn("rundll32", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", detached: true }).unref();
    }
  });
});

const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({
    client_id: config.GOOGLE_CLIENT_ID.trim(),
    client_secret: config.GOOGLE_CLIENT_SECRET.trim(),
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  }),
});
const token = await tokenRes.json();
if (!tokenRes.ok || !token.refresh_token) stop(`แลกสิทธิ์กับ Google ไม่สำเร็จ: ${token.error_description ?? token.error ?? tokenRes.status}`);
if (!token.scope?.split(" ").includes(SCOPE)) stop("ยังไม่ได้ติ๊กอนุญาตสิทธิ์ Google Drive กรุณารันใหม่แล้วติ๊กอนุญาต");
saveEnv({ GOOGLE_REFRESH_TOKEN: token.refresh_token });

async function call(url, body) {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) stop(`Google แจ้งว่า: ${data.error?.message ?? res.status}\n  ถ้าข้อความบอกว่า API ยังไม่เปิด ให้เปิดตามลิงก์ในข้อความ รอ 1-2 นาที แล้วรันใหม่`);
  return data;
}

const { user } = await call("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)");
let sheetId = config.GOOGLE_SHEET_ID?.trim();
if (sheetId) {
  await call(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=spreadsheetId`);
} else {
  const sheet = await call("https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId", {
    properties: { title: "HR Case Center", locale: "th_TH", timeZone: "Asia/Bangkok" },
    sheets: [{ properties: { title: "เริ่มต้น" } }],
  });
  sheetId = sheet.spreadsheetId;
  saveEnv({ GOOGLE_SHEET_ID: sheetId });
}
console.log(`✓ เชื่อมบัญชี ${user.emailAddress} แล้ว
✓ Google Sheets: https://docs.google.com/spreadsheets/d/${sheetId}/edit

ปิดแล้วเปิด npm run dev ใหม่ จากนั้นเปิดหน้าเว็บ 1 ครั้ง ระบบจะสร้าง 4 แท็บให้เอง`);
