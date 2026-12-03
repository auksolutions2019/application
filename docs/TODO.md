# First Choice Laptops: done and pending (updated 3 Dec 2026)

Most important first. Who does it is in brackets. "Checked" means Claude checked it from outside;
"you said" means it was reported, not checked.

## Done
- **App live, version fcl-v12**, on both first-choice-laptops.pages.dev and app.firstchoicelaptops.com (checked 3 Dec).
  Code pushed to GitHub (commit 5533670 and earlier).
- **Custom domain** app.firstchoicelaptops.com: connected, and all 4 login functions accept both addresses (checked 29 Nov).
- **Database updated** with setup parts 1 to 4 on 3 Dec (you said). It now has: add laptops to a lot, RAM/storage
  "Not available", the new Excel export. Setup is now 4 parts (setup_part1.sql to setup_part4.sql).
- **New in fcl-v11 / v12:**
  - Lots: **Add laptops** to a lot later (next sticker numbers), 🗑 delete one laptop from the lot list (admin).
  - Add a new lot: kept on the phone after every tap, **Save and finish later**, **Clear all**.
  - **Print labels**: 21 per A4 sticker sheet (3 × 7, 63.5 × 38.1 mm). Select laptops (All laptops: checkboxes,
    Select all; Lots: ticked or all; one laptop: Print label). Start from label 1–21, Move right/down (kept on the
    phone), Test print (borders only). The old 4-per-row stickers are still there as an option.
  - Label name **FCL-model** (FCL-brand when no model, just FCL when neither).
  - RAM and storage **Not available**: shown as NA everywhere (specs, filters, bills, Excel export).
- **Earlier (checked 21 Nov):** sign-ups off, all 5 Edge Functions with Verify JWT off, APP_ORIGIN set, keep-alive
  green on 11 Nov, app Settings filled in, app installed on the phones.
- **Tests on this PC (3 Dec):** 337–339 database checks, 26 unit, 36 Excel import, 163 browser checks, all pass.
  A fresh setup and the live upgrade path end up with exactly the same database.

## 1. Dealer questions, then the Excel import (dealer, then you)
- Ask the dealer:
  - lot 10: is the cost the line total or the price per laptop, and is the date 1 Sep?
  - lot 13's date (it was entered late)
  - the 3 sales on the "wc" tab: lot 12 or lot 13?
  - two possible double entries: 19 Oct "i5 6th 8/256" (Lead Matrix) and 27 Sep "HP pentinum 360" (OLX)
  - are "elec city office" and "electronic city" the same customer?
- Then log in as admin: More → Backup and import → Dealer's Excel file. Answer the preview questions the way the
  dealer said. Check the preview shows total sales of ₹4,97,400, then click Import.
- Right after: More → Backup and import → Export → Excel and JSON, as the first backup.
- Note: "8/n" in the dealer's file is read as storage "not entered", not "Not available" (decided 3 Dec).

## 2. Label sheet: test and calibrate (you)
- Phones: close and reopen the app to get fcl-v12.
- Print labels → **Test print** on plain paper, hold it against the sticker sheet. Fix with Move right / down.
- The default sizes add up to 209.9 of 210 mm across (right margin 7.3 mm). If the real sheet differs, tell Claude
  the measurements (they are in LABEL_SHEET in ui/labels.js).
- Print one real sheet and scan a label with the Scan screen.
- When the 21-label sheet works, tell Claude to remove the old 4-per-row stickers.

## 3. Fix from the code review (Claude, when you say)
- **PIN lock can be bypassed** by many guesses sent at the same time (auth-login, change-pin). Needs a small
  database change and a redeploy of those 2 functions. Most important of these.
- admin-users: "role changed" / "user turned off" is reported even if saving failed.
- A saved test for the two-address login setting (APP_ORIGIN).
- README: the hosting and own-domain steps still say to set APP_ORIGIN to one address; it should be a list.

## 4. Cloudinary secrets for deleting photos (you, if not done yet)
- Cloudinary → Settings → API Keys: copy the Cloud name, the API Key and the API Secret.
- Supabase → Edge Functions → Secrets: add `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`.
- Without them, a deleted photo leaves the app but stays in Cloudinary. Test 6 (Photos) proves it.

## 5. Keep-alive check (you)
- GitHub (auksolutions2019) → application → Actions → Keep Supabase awake. The latest run should be green.
- Claude cannot see this (private repo, no GitHub tool on this PC). Send a screenshot.

## 6. Real-phone tests (you)
- **New features:** add a lot with RAM/storage Not available; Add laptops to a lot; delete one laptop from a lot
  (restore it from Recently deleted); close the Add lot screen halfway and open it again.
- **Two phones:** sell on one; it shows on the other within seconds.
- **Scan:** the live camera on a label; Choose from gallery with a WhatsApp photo; Share → First Choice from WhatsApp.
- **Photos:** add one, delete one, and check it's gone in Cloudinary.
- **Low stock:** an accessory with stock 3, sell 2. The 🔔 shows a count; allow phone notifications when asked.
- **PIN lock:** 5 wrong PINs lock the login for 15 minutes. Use a test user, not the admin.

## 7. Bill printing (you)
- One black-and-white bill on the printer, and one colour PDF.
- Scan the warranty QR on the printed bill with a phone camera.

## 8. Weekly habit (you or the dealer)
- Every week: More → Backup and import → Export → Excel and JSON. Keep the files private, off the shop phones.

## 9. Users (you, when needed)
- More → Users → Add a user: Raheem as Co-admin, each worker as Staff.
- The extra admin: log in once and change the PIN (More → Change my PIN).

## 10. Ideas, not built yet (ask Claude when wanted)
- A "Reverse payment" button for a single payment (today only Undo sale and Return reverse payments).
- Phone notifications while the app is fully closed (needs a push server).
- Lot expenses in the co-admin's export (left out on purpose).
- Unfinished lots are kept on one phone only; they could move to the database to continue on another phone.
