# Aravind: install and upgrade guide

This guide is for Aravind IT and the person who runs the screening phones. It moves the
Aravind gateway from the ZIP bundle to the Windows installer, switches the phones to the new
app, and turns on HTTPS between them. It also covers a new gateway computer.

Follow it from top to bottom on the day of the switch. It takes about one hour, with
Visilant on a remote session.

> **Warning:** Use only made-up test patients for every test in this guide. Never use a real
> patient's order.

## What changes

| | Before (ZIP) | After (installer) |
|---|---|---|
| How the gateway is installed | Unzip a folder, run `Gateway.cmd` | Run `InSight-Gateway-Setup-<release>.exe` |
| Updates | A new ZIP, by hand | Run the newer installer; it keeps everything |
| Phone app | APK file copied to the phone | Google Play, internal testing |
| Phone ↔ gateway | HTTP, port 8080 | HTTPS, port 8443, with a certificate from Visilant |
| Settings, accounts, waiting images | | Kept. Nothing is entered again |

Once the installer finishes on a gateway that is already set up, the gateway accepts phones
**only over HTTPS**. The old phone app speaks HTTP, so it can no longer reach the gateway. This
is why the phones are switched on the same day, in the order below.

## What you receive from Visilant

Visilant sends these in **two separate channels**: the files in one, the password in another.

| Item | What it is | Where |
|---|---|---|
| Installer | `InSight-Gateway-Setup-<release>.exe`. Visilant tells you the release to install | A download link Visilant sends with the files |
| Checksum | `InSight-Gateway-Setup-<release>.exe.sha256`, the installer's SHA-256 | Same place as the installer |
| Certificate | `<site>.p12`, this gateway's HTTPS certificate. One per gateway computer | Sent by Visilant |
| Certificate password | Opens the `.p12`. It is not a Windows or gateway password | Sent separately |
| Phone app | Google Play internal testing invitation | A link Visilant sends with the files |

> **Caution:** Do not double-click the `.p12`. Windows would offer to import it into its
> certificate store, where other programs can use the gateway's private key. Leave it in the
> folder you saved it to; the installer reads it from there.

Give Visilant, before the day:

- The Google account (Gmail address) of every phone that will run the app. Visilant adds them as
  testers; the Play link works only for those accounts.
- Confirmation that the gateway computer has a **reserved IP address**.

## Before the day

1. **Phones.** Android 9 or newer, 64-bit. Each phone is signed in to Google Play with an
   account you gave Visilant.
2. **Gateway computer.** Windows 10 or 11, 64-bit, with an administrator account. The date and
   time are correct (a wrong date makes the certificate look invalid).
3. **Endpoint protection.** The installer is not code-signed yet. If your antivirus or
   application control needs it, allow the installer by its SHA-256 from the `.sha256` file.
4. **Port 8443.** Nothing else on the gateway computer uses TCP port 8443.

## On the day

```mermaid
flowchart TD
    A["1. Send everything waiting on the phones"] --> B["2. Check the installer file"]
    B --> C["3. Run the installer over the ZIP install"]
    C --> D["4. Check the gateway"]
    D --> E["5. Install the new app on each phone"]
    E --> F["6. Test screening, check the PACS"]
    F --> G["7. Restart the computer, check again"]
```

### 1. Send everything waiting on the phones

The old app on each phone may hold screenings that are not yet sent. After step 3 it cannot send
them, and removing the app in step 5 deletes them.

1. Stop screening on every phone.
2. Open the app on each phone, connected to the hospital Wi-Fi, and wait until nothing is
   waiting to be sent.
3. Do not take new photographs until step 6.

Images already on the gateway and waiting for the PACS are safe: the installer keeps them and
sends them after it finishes.

### 2. Check the installer file

1. Save the installer, its `.sha256` file and the `.p12` in one folder on the gateway computer,
   for example `Downloads`.
2. Open PowerShell in that folder and run:

    ```powershell
    Get-FileHash .\InSight-Gateway-Setup-<release>.exe -Algorithm SHA256
    ```

3. The hash it prints must equal the one in the `.sha256` file. If it does not, stop and tell
   Visilant. Do not run the file.
4. Right-click the installer → **Properties** → tick **Unblock** → **OK**.

### 3. Run the installer

1. Close the gateway's dashboard and setup pages in the browser. Leave the gateway running; the
   installer stops it itself.
2. Double-click the installer and allow the Windows administrator prompt. If Windows shows
   "Windows protected your PC", choose **More info** → **Run anyway**. "Unknown publisher" is
   expected until the installer is signed.
3. **Checking this computer.** Takes a few seconds.
4. **Gateway already installed.** The installer has found the ZIP gateway and will update it.
   Settings, accounts and waiting images are kept.
5. **Secure connection for phones.** Choose the `.p12` with **Browse…** and type the
   certificate password. **Next** checks the file before anything changes. If a sentence in red
   appears, see [windows-gateway.md](windows-gateway.md#https-certificate).
6. **Ready to install** names the certificate. Select **Install** and keep the computer on until
   it finishes. Starting the gateway and checking the secure connection can take up to
   3 minutes.
7. **The last page** shows the phone address, `https://<IP>:8443`, one line per network
   address. Write down the line for the hospital LAN; the phones need it in step 5. If several
   addresses are listed, ask IT which one the phones reach.
8. Delete the `.p12` from the folder and empty the Recycle Bin. Keep the password with
   Aravind IT; you need it only if the certificate is ever installed again.

If the installer stops with "Nothing was changed", read its sentence, fix what it names and run
it again. The ZIP gateway keeps running. Other messages are in
[windows-gateway.md](windows-gateway.md#when-the-installer-refuses).

From now on, update the gateway only with the installer. Do not run `Gateway.cmd` from the old
ZIP folder again.

### 4. Check the gateway

On the gateway computer:

1. Open **Gateway Setup** from the desktop. Its status page shows the new release, and the
   worklist and PACS as reachable.
2. Open the dashboard from that page and sign in with the same account as before.
3. Images that were waiting for the PACS before the update are delivered within a few minutes.
4. **First installation only: map the vision fields.** In the dashboard open **Diagnostics →
   Explain this worklist** and select **Inspect incoming records** while a made-up
   anterior-segment test order, with VA and BCVA entered, is open in Freedom. In the
   received record find the tags that hold right- and left-eye VA and BCVA (Aravind IT can
   confirm them). Enter them under **Vision fields**, one tag per value, or the text tag and
   a pattern if Freedom puts them in one field. Select **Preview these vision fields**: the
   rows with every mapped value should match the open orders that have acuity entered. Then
   **Save vision fields**. Close the inspected records with **Clear records**.

### 5. Install the new app on each phone

On each phone:

1. **Remove the old app.** Settings → Apps → the Visilant app → **Uninstall**. Do this only after
   step 1 showed nothing waiting.
2. Open the Google Play invitation link from Visilant on the phone, select **Accept invite**, then
   **Download it on Google Play** and **Install**.
3. Open the app. Enter the gateway address from step 3 without `https://`, for example
   `192.168.1.20:8443`, and the same email and password as before.
4. **Patients to Screen** shows today's worklist.

If sign-in says it cannot reach the gateway, check that the phone is on the hospital Wi-Fi, that
the address and port 8443 are right, and that the phone's date and time are correct.

Later app updates come through Google Play like any other app.

### 6. Test screening, check the PACS

1. Pick a made-up test patient order on the phone and do a full screening.
2. Submit it. On the gateway dashboard the images move to **Sent**.
3. Aravind IT opens the study in the PACS viewer and confirms the photographs are in the right
   study, with the right eye.

### 7. Restart the computer, check again

1. Restart the gateway computer and sign in to Windows.
2. Within two minutes, the status page shows the gateway running. Nobody needs to start it.
3. On a phone, pull down **Patients to Screen** to refresh. It loads.

Screening can start again.

## A new gateway computer

For a computer that has never run the gateway, follow
[windows-gateway.md](windows-gateway.md#install-and-complete-setup). In short:

1. Do steps 2 and 3 above. There is no "Gateway already installed" page, and the last page
   opens **Gateway Setup**.
2. In **Gateway Setup**, use **Have a prepared site file?** if Visilant prepared one, or type the
   worklist and PACS details. **Save & test connections**, create the first account, and select
   **Activate**. HTTPS starts at this point.
3. Do steps 5 to 7 above, then **Finish setup** in Gateway Setup.

Each gateway computer needs its own `.p12`. Do not reuse another gateway's certificate.

## Later

- **Updating the gateway.** Visilant sends a newer installer and its `.sha256`. Check it (step 2)
  and run it. On the certificate page, keep **Keep the installed certificate** selected. No
  `.p12` is needed.
- **Replacing the certificate** (lost or stolen computer, or Visilant asks): see
  [windows-gateway.md](windows-gateway.md#https-certificate).
- **Before real patients**, the go-live list in
  [aravind-deployment.md](aravind-deployment.md#before-go-live) must be complete, including the
  worklist filter.

## If something goes wrong

1. Do not delete `C:\ProgramData\Visilant`. It holds the settings, the accounts and every image
   not yet in the PACS.
2. Do not run `Gateway.cmd` from the old ZIP folder.
3. On the gateway computer, open **Collect support files** from the desktop and select **Yes**
   when Windows asks for permission. After up to a minute the window shows where it saved
   `Visilant-support-<date>-<time>.zip` on the Desktop. It works even when the gateway is
   stopped, and contains no patient data, passwords or images.
4. Email to Visilant:
   - that zip file from the Desktop;
   - a screenshot of the error on the phone, and of the phone's **Device Status** screen;
   - what happened, and the local time it happened.
5. Common problems and fixes are in [troubleshooting.md](troubleshooting.md).

Visilant sends the name and number of your contact for the switch with the files.
