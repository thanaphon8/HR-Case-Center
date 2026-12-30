# วิธีเชื่อม HR Case Center กับ Google Sheets

ทำครั้งเดียว ใช้บัญชี Google ของ HR ทุกขั้นตอน ชื่อเมนูอาจต่างไปเล็กน้อยถ้า Google ปรับหน้าเว็บ

## 1. สร้างโปรเจกต์และเปิด API

1. เข้า https://console.cloud.google.com ด้วยบัญชี HR
2. สร้างโปรเจกต์ใหม่ ชื่อ `HR Case Center`
3. เปิดใช้งาน (Enable) 2 ตัวนี้ โดยดูให้แน่ใจว่าเลือกโปรเจกต์ที่เพิ่งสร้าง
   - https://console.cloud.google.com/apis/library/sheets.googleapis.com
   - https://console.cloud.google.com/apis/library/drive.googleapis.com

## 2. ตั้งค่าหน้าขออนุญาต

1. เข้า https://console.cloud.google.com/auth/overview แล้วกดเริ่มต้น (Get started)
2. ชื่อแอป `HR Case Center` และใส่อีเมล HR
3. กลุ่มผู้ใช้ (Audience)
   - ถ้าเลือก **Internal** ได้ (มีเฉพาะ Google Workspace) ให้เลือกอันนี้
   - ถ้าเป็น Gmail ธรรมดา เลือก **External** แล้วไปที่เมนู Audience หัวข้อ Test users กด **Add users** ใส่อีเมล HR

> ช่วงทดลองใช้สถานะ Testing ได้ แต่การเชื่อมหมดอายุทุก 7 วัน ให้รัน `npm run google:setup` ใหม่ ข้อมูลใน Sheet ไม่หาย
>
> ก่อนใช้งานจริงต้องกด **Publish app** ปุ่มนี้อาจกดไม่ได้จนกว่าจะใส่ลิงก์หน้าแรกและนโยบายความเป็นส่วนตัวในเมนู Branding ซึ่งต้องอยู่บนโดเมนของเราเอง จึงทำได้หลังเอาระบบขึ้นเว็บ

## 3. สร้างกุญแจ

1. เข้า https://console.cloud.google.com/auth/clients แล้วกดสร้าง Client
2. ประเภทเลือก **Desktop app**
3. คัดลอก Client ID และ Client secret
4. สร้างไฟล์ชื่อ `.env.local` ในโฟลเดอร์โปรเจกต์ ใส่ 2 บรรทัดนี้

```
GOOGLE_CLIENT_ID=วาง Client ID
GOOGLE_CLIENT_SECRET=วาง Client secret
```

ห้ามส่งค่าในไฟล์นี้ให้ใคร รวมถึงในแชท ไฟล์นี้ไม่ถูก commit

## 4. เชื่อมบัญชี

```powershell
npm run google:setup
```

เบราว์เซอร์จะเปิดขึ้นมา ให้ล็อกอินด้วยบัญชี HR แล้วกดอนุญาต ระบบขอสิทธิ์เฉพาะไฟล์ที่ระบบสร้างเอง มองไม่เห็นไฟล์อื่นใน Drive

เสร็จแล้วปิดและเปิด `npm run dev` ใหม่ แล้วเปิดหน้าเว็บ 1 ครั้ง ระบบจะสร้าง 4 แท็บให้

## 5. ตั้งค่าบน Vercel

1. เปิดโปรเจกต์ใน Vercel ไปที่ **Settings > Environment Variables**
2. เพิ่ม 5 ค่านี้ 4 ค่าแรกคัดลอกจาก `.env.local` ในเครื่อง
   - `GOOGLE_CLIENT_ID`
   - `GOOGLE_CLIENT_SECRET`
   - `GOOGLE_REFRESH_TOKEN`
   - `GOOGLE_SHEET_ID`
   - `HR_PASSWORD` ตั้งเอง อย่างน้อย 12 ตัวอักษร เดายาก และไม่ซ้ำกับรหัสผ่านอื่น
3. กดบันทึก แล้วไปที่ **Deployments** กด **Redeploy** ค่าใหม่มีผลเฉพาะ deploy ใหม่

เข้าหน้า HR ด้วยอีเมลที่อยู่ในแท็บ "ตั้งค่า" ของ Sheet กับรหัสผ่านนี้

ช่วงที่ Google ยังเป็น Testing ให้รัน `npm run google:setup` ใหม่ทุก 7 วัน แล้วแก้ `GOOGLE_REFRESH_TOKEN` บน Vercel และ Redeploy

## การใช้งาน Sheet

- **แก้เองได้:** แท็บ "ประเภทความผิด" (มีผลภายใน 5 นาที) และอีเมล HR ในแท็บ "ตั้งค่า"
- **ห้ามแก้:** แท็บ "เคส" และ "ประวัติ" ให้แก้ผ่านหน้า HR ห้ามเปลี่ยนชื่อแท็บหรือสลับคอลัมน์
- แท็บ "เคส" มีเลขเคสและชื่อพนักงาน แชร์ให้เฉพาะ HR ที่เกี่ยวข้อง

## ไฟล์ PDF ใน Drive

- ระบบสร้างโฟลเดอร์ `HR Case Center` ให้เองเมื่อมีไฟล์แรก ข้างในมี `เคส` และ `แบบฟอร์มกลาง`
- เปลี่ยนชื่อหรือย้ายโฟลเดอร์ได้ แต่ห้ามลบ และห้ามเปิดแชร์แบบ "ทุกคนที่มีลิงก์"

## ถ้ามีปัญหา

| อาการ | วิธีแก้ |
|---|---|
| ขึ้นว่าการเชื่อมบัญชีหมดอายุ | รัน `npm run google:setup` ใหม่ จะใช้ Sheet เดิม |
| Google แจ้งว่า API ยังไม่เปิด | ทำข้อ 1 ให้ครบ รอ 1-2 นาที แล้วรันใหม่ |
| อยากกลับไปใช้ข้อมูลในเครื่อง | ลบบรรทัด `GOOGLE_SHEET_ID` ใน `.env.local` แล้วเปิด `npm run dev` ใหม่ (จดค่าไว้ก่อนถ้าจะกลับมาใช้) |
