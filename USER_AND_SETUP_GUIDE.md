# Minty Mobiles — Owner Guide, Glossary & Scanner Setup

## 1. Starting the Software & Shortcuts
- Double-click **Minty Mobiles.exe** on your Desktop or in `D:\Minty Mobiles\` (launches `release\Minty Mobiles-win32-x64\Minty Mobiles.exe`). If already open from earlier, close and reopen it once so the v5 update loads.
- **Keyboard Shortcuts**:
  - `B`: Open **Customer Billing**
  - `N`: Open **New Deal**
  - `P`: Quick **Receive Payment**
  - `Ctrl + Enter`: Save current **Customer Bill** / **New Deal**
  - `Ctrl + K` or `/`: Global Search (IMEI, last 4–6 digits, model, contact, bill #)
  - `?`: Shortcuts cheat-sheet
  - `Esc`: Close modal

---

## 2. Business Glossary (Exact Terms Used Everywhere)
- **Customer**: Person who buys from us, sells to us, or exchanges phones.
- **Vendor**: Person or business from whom we buy stock.
- **Dealer Partner**: Nearby mobile shop or reseller who takes phones from us for resale and pays later.
- **Stock (`In Stock`)**: Phones physically available in our shop.
- **With Dealer Partner**: Phones currently handed over to a Dealer Partner.
- **Phone In / Phone Out**: Always from our shop's point of view (`In` = comes to us; `Out` = leaves us).
- **Amount to Receive**: Money someone owes us.
- **Amount to Pay**: Money we owe someone.
- **Settled**: Nothing owed either way (`₹0`).
- **Return vs Cancel**: **Return** is a real later event linked to the original deal at original price; **Cancel Deal** reverses a mistaken deal with a mandatory reason.

---

## 3. Customer Billing & One-Screen "New Deal"
- **Customer Billing (`B`)**: Dedicated tab for selling directly from `In Stock`. Search or select by **Model Name or IMEI**, see each selected phone's details including its supplying **Vendor** (without exposing your Vendor purchase cost), optionally include a trade-in phone, and generate the Customer Bill with zero Vendor entry required.
- **New Deal (`WHO -> PHONES OUT -> PHONES IN -> MONEY -> SAVE`)**:
  1. **Add Stock (Vendor)**: Optional Vendor & optional IMEI/details (missing details go to **Stock -> Complete Later**).
  2. **Customer Bill / Buy from Customer / Exchange**: Single combined bill for Exchange (`Phones Out - Phones In = Net`); **Walk-in Customer** must settle in full on the spot.
  3. **Give to Dealer Partner**: Status becomes **With Dealer Partner** and **Amount to Receive** starts immediately at handover.
  4. **Dealer Partner Confirms Sale**: Marks phone **Sold (via Dealer Partner)** without double-charging.
  5. **Dealer Partner Returns / Customer Return / Return to Vendor**: Reverses value cleanly via ledger Return Credit; refunds or credits show clearly.
  6. **Receive Payment / Make Payment**: Updates balances automatically; shared Vendor + Dealer Partner contacts keep separate balances until you click **Settle against each other**.

---

## 4. Official Phone Scanner Setup (Android & iPhone) & Gun Switch
1. Connect your PC and official phone to the same **Shop Wi-Fi**.
2. Click **Connect Scanner** in the top bar:
   - **Step 1 (Once per phone — Trust HTTPS Certificate)**: Scan the Step 1 QR (`http://<PC-IP>:8080/setup-cert`):
     - **Android**: Download `.crt` -> *Settings -> Security & Privacy -> More Security -> Encryption & Credentials -> Install a certificate -> CA certificate*.
     - **iPhone (Safari)**: Download `.crt` -> *Allow* -> *Settings -> Profile Downloaded -> Install* -> *Settings -> General -> About -> Certificate Trust Settings* -> enable full trust for **Minty Mobiles Local Root CA**.
   - **Step 2 (Pair Phone)**: Scan the Step 2 QR (`https://<PC-IP>:8443/scanner?pair=...`), name your phone, and tap **Pair This Phone**. Add to Home Screen to install as an app.
3. **Phone vs. Hardware Scanner Gun Switch**: Click **Source: Phone** (or **Source: Scanner Gun**) in the desktop top bar and enter your **Owner Passcode** to switch exclusively between wireless phone scanning and a USB/Bluetooth 2D barcode gun.

---

## 5. Backups, Restore & Data Health
- Automatic daily WAL-safe backups run into `D:\Minty Mobiles\backups\`.
- Run **Settings -> Backup Now** or **Reports -> Data Health Check** anytime. Restore any backup from **Settings** (a pre-restore snapshot is always saved first).
