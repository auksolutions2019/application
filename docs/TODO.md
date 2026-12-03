# First Choice Laptops: done and pending (updated 3 Dec 2026)

"Checked" means Claude checked it from outside; "you said" means it was reported, not checked.

## Pending

### 1. Make the PIN lock fix live (you, in this order)
The code is pushed, but it only works after both steps, **in this order**:
1. **Back up** (More → Backup and import → Export), then run **setup_part1.sql to setup_part4.sql** in the
   Supabase SQL Editor (each in a new query, in order). It adds `pin_try`, the new try counter.
2. **Then** redeploy 3 Edge Functions with the dealer's account: **auth-login, change-pin, admin-users**
   (Edge Functions → open each → Code → paste `supabase/functions/<name>/index.ts` → Deploy; Verify JWT stays off).
   - Deploying before step 1 stops logins ("Could not check the PIN") until the SQL is run.
3. Tell Claude "check the PIN fix": the login and the 5-try lock still work, on both addresses.

### 2. Old 4-per-row stickers (you decide)
- The 21-label sheet is tested (you said). Say "remove old stickers" and Claude removes the old option.

### 3. Ideas, not built yet (ask Claude when wanted)
- A "Reverse payment" button for a single payment (today only Undo sale and Return reverse payments).
- Phone notifications while the app is fully closed (needs a push server).
- Lot expenses in the co-admin's export (left out on purpose).
- Unfinished lots are kept on one phone only; they could move to the database to continue on another phone.

### Every week (you or the dealer)
- More → Backup and import → Export → Excel and JSON. Keep the files private, off the shop phones.

## Done

### Fixed in the code on 3 Dec (live after Pending 1)
- **PIN lock:** each try is counted before the PIN is checked, in one database step (`pin_try`), so guesses sent at
  the same time stop at 5. Only the Edge Functions (service key) can run it.
- **Users screen:** "role changed" and "user turned off" are shown only when the save worked.
- A saved test for the two-address APP_ORIGIN setting; README says to add a new domain to the list, not replace it.

### Done by you (you said, 3 Dec)
- Dealer questions answered and the Excel import done; first backup taken.
- Label sheet test-printed, calibrated and scanned.
- Cloudinary secrets added; keep-alive run green.
- Real-phone tests (new features, two phones, scan, photos, low stock, PIN lock) and bill printing tests.
- Users added (Raheem as Co-admin, the workers as Staff); the extra admin's PIN changed.

### App and database
- **App live, version fcl-v12**, on both first-choice-laptops.pages.dev and app.firstchoicelaptops.com (checked 3 Dec).
- **Custom domain** app.firstchoicelaptops.com: all 4 login functions accept both addresses (checked 3 Dec).
- **Database** updated with setup parts 1 to 4 on 3 Dec (you said; "add laptops to a lot" checked live 3 Dec).
- Features in fcl-v11 / v12:
  - Lots: **Add laptops** to a lot later (next sticker numbers), 🗑 delete one laptop from the lot list (admin).
  - Add a new lot: kept on the phone after every tap, **Save and finish later**, **Clear all**.
  - **Print labels**: 21 per A4 sticker sheet, with start position, Move right/down and Test print.
    Sheet sizes are in LABEL_SHEET in ui/labels.js.
  - Label name **FCL-model** (FCL-brand when no model, just FCL when neither).
  - RAM and storage **Not available**: shown as NA everywhere. Excel import "8/n" still means "not entered".
- Earlier: sign-ups off, all 5 Edge Functions with Verify JWT off, APP_ORIGIN with both addresses, app Settings
  filled in, app installed on the phones.
- **Tests on this PC (3 Dec):** 344–346 database checks, 42 unit, 36 Excel import, 163 browser checks, all pass.
  A fresh setup and the live database after the setup parts end up exactly the same.
- Setup is in 4 parts (setup_part1.sql to setup_part4.sql); re-running them upgrades the live database and keeps data.
