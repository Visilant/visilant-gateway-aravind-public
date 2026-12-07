# Windows gateway installation and one-time setup

The gateway runs on a Windows x64 computer on the hospital network. The existing
InSight-Gateway phone app and APK need no changes. The gateway ships as one Windows
installer, `InSight-Gateway-Setup-<release>.exe`, that includes Node 22, the gateway's
production dependencies, DCMTK and portable ImageMagick. The same files also ship as a ZIP. Installation
and everyday operation do not download software or require internet access.

## Prepare before the Aravind call

Have site IT confirm a stable/reserved Windows LAN address and supply:

- Worklist and PACS server addresses, ports and remote AE titles.
- Permission to use the gateway calling AE (`VISILANT` by default) at each endpoint.
- How orders for this device are marked: a scheduled station AE title, a modality used by
  no other device, or a fixed procedure ID. See [worklist.md](worklist.md#the-three-filters).
- The agreed sent-image retention policy.
- A synthetic order for the first screening and someone who can inspect its study in PACS.

The wizard prefills `ARAVIND`, gateway port `8080`, both DICOM ports `104`, both
calling AEs `VISILANT`, account name `aravind.operator`, and Visilant's DICOM UID root
`1.2.826.0.1.3680043.10.1338`. These are editable
convenience defaults, **not confirmed hospital settings**. Remote hosts/AE titles,
procedure ID, email and password are deliberately not invented. Use a
site-specific centre code if more than one centre is being installed.

The default queue settings are immediate sending, a 30-second retry interval, and
20 attempts. `KEEP` retains the latest 10 sent images, matching the existing gateway
configuration default. Waiting images are never removed by setup. Confirm retention
with IT in Advanced settings. The wizard fixes database/capture paths beneath
`C:\ProgramData\Visilant`, even when a prepared JSON file specifies other paths.

To prepare a site file, fill a copy of `config.example.json` with confirmed details
and load it using **Have a prepared site file?**. It must satisfy the existing config
schema and should include a worklist filter. Do not include credentials or patient data.
Keep site files out of Git. A prepared file avoids typing the hospital fields during
the remote call; the wizard still tests the connections on the actual computer.

## Install and complete setup

1. Download the installer and the certificate file (`.p12`) to the same folder. Do not
   double-click the `.p12` ([why](#https-certificate)). Verify the installer's SHA-256
   against the separately supplied checksum:

   ```powershell
   Get-FileHash .\InSight-Gateway-Setup-<release>.exe -Algorithm SHA256
   ```

   The installer is not yet code-signed. Right-click it → **Properties** → tick **Unblock**
   (or run `Unblock-File` on it), so Windows SmartScreen does not stop it. If SmartScreen
   still shows "Windows protected your PC", choose **More info → Run anyway**. Endpoint
   protection may need to allow the file by its SHA-256.
2. Run the installer and allow Windows administrator elevation ("Unknown publisher" until
   the installer is signed). Keep the computer on until it finishes. It checks the
   computer, asks for the HTTPS certificate file and its password
   ([HTTPS certificate](#https-certificate)), installs under `C:\Program Files\Visilant\InSight-Gateway`, protects the data
   directory for SYSTEM and Administrators, registers a Windows startup task with automatic
   restart, adds the firewall rules and starts the gateway. Keep **Open Gateway Setup**
   ticked on the last page: it opens the browser wizard.
   The task runs as SYSTEM; use local fixed storage, not mapped network drives.

   With the ZIP instead: verify the ZIP's SHA-256, extract all of it, and run
   **Gateway.cmd** from the extracted folder. It installs the same way, but without the HTTPS
   certificate: use the installer when phones need HTTPS.
3. Complete the browser wizard at `http://127.0.0.1:8081` **on the Windows computer**:
   check the computer, save/test hospital connections, and create the first account.
   That account has the existing `ADMIN` role and also works on the phone. The
   password is hashed in SQLite and is never written to the setup progress file.
4. Enter the displayed LAN address and that account on the phone's existing login
   screen. Refresh **Patients to Screen**. The wizard detects successful sign-in and
   worklist requests from a network client; confirm that client was the intended phone.
   If several network adapters are listed, ask IT which address the phone can reach.
5. Perform a **synthetic** screening. The wizard separately shows gateway receipt,
   PACS acceptance and waiting/failed counts. Have IT confirm that the intended
   synthetic order and images appear in the correct PACS study. Connectivity alone
   does not establish worklist matching, image display or site acceptance.
6. Restart the Windows computer. Reopen **Gateway Setup** from the desktop and confirm
   the phone reconnects. The installed wizard requires an observed restart before
   completion, plus explicit confirmation of startup, synthetic data and PACS viewing.
7. Select **Finish setup**. Subsequent visits show a small status page with worklist,
   PACS and queue status and a link to the existing authenticated gateway dashboard.

The installer adds one inbound Windows Firewall rule for phones. Without HTTPS it is
`Visilant InSight-Gateway`, on the gateway port (8080 unless changed in the wizard). With HTTPS
on, it is `Visilant InSight-Gateway HTTPS`, on the HTTPS port (8443), and the HTTP rule is
removed, because plain HTTP then answers only on the gateway computer. Either rule allows only
the bundled `node.exe`, only TCP on its port, and only from the local subnet. It applies to the Domain, Private
**and Public** profiles: Windows often classes a hospital LAN as Public on a PC that
is not domain-joined, and phones would then be silently blocked. The port and
local-subnet limits keep the Public profile narrow. Running the installer again
checks the rule and recreates it if it is missing or has the wrong scope. Each gateway
start also moves the rules to the ports saved in the wizard, and to whether HTTPS is on. If you change the gateway
port, restart the computer or run the installer again before the phone test.
Hospital IT must approve routing or additional firewall rules for a phone on another
VLAN. Setup itself binds only to
loopback on port 8081 and checks Host, Origin, Fetch Metadata and a per-launch request
token.

When `config.json` has an `https` block, each gateway start also keeps a second rule,
`Visilant InSight-Gateway HTTPS`, on the HTTPS port with the same scope. When the block is
removed, the next start removes that rule.

## HTTPS certificate

Phones send patient images to the gateway over an encrypted HTTPS connection. Each gateway has
its own certificate from Visilant; phones accept only certificates Visilant issued. Visilant
sends two things, by two different channels:

- the certificate file, `<site>.p12`, next to the installer;
- its password, separately.

> **Do not double-click the certificate file.** Windows would open its Certificate Import Wizard
> and put the gateway's private key into the Windows certificate store, where other programs can
> use it. Leave the file where you downloaded it; the installer reads it from there.

**On every run, the installer shows "Secure connection for phones"** after "Checking this
computer" (and "Gateway already installed", on an update):

- **A valid certificate is installed**: the page shows its issuer, serial and install date.
  **Keep the installed certificate** is selected; **Replace it with a new certificate file**
  shows the file and password fields.
- **No certificate is installed**: choose the `.p12` with **Browse…** and type the password
  Visilant sent with it (not a Windows or gateway password). This is required: a release
  installer has no way to skip it. **Cancel** changes nothing.
- **The installed certificate can't be used** (for example "the key file is missing"): the same
  required fields, with the reason above them. The installer never keeps a copy of the `.p12`,
  so you need the file and password again.

**Next** checks the file before anything is installed. On failure you stay on the page with
one sentence in red:

| Message starts with                                                                  | What to do                                                                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| "The password does not open this file."                                              | Retype the password Visilant sent with this file.                          |
| "This is not a certificate file." / "...not the certificate file Visilant sent"      | Choose the `.p12` Visilant sent for this gateway.                          |
| "This is not a Visilant gateway certificate."                                        | The file was not issued by Visilant. Ask Visilant for this gateway's file. |
| "This certificate is not valid today."                                               | Check the computer's date and time, then ask Visilant.                     |
| "This certificate is not for gateway.visilant." and other "Ask Visilant..." messages | Ask Visilant for a new certificate file.                                   |

The **Ready to install** page names the certificate that will be installed, or says the
installed one is kept. While installing, the installer writes the certificate to
`C:\ProgramData\Visilant\tls\`, adds the `https` block to `config.json`, starts the gateway
and checks that the gateway serves the new certificate ("Checking the secure connection. This
can take up to 3 minutes..."). The last page shows the phone address:
**https://`<IP>`:8443**, one line per network address. On a new computer it reads "After
Gateway Setup, phones connect to this gateway at ...". Set that address on each phone.

If the gateway cannot serve the new certificate (for example another program uses port 8443),
the gateway puts the previous settings back and keeps running, and the last page says why. Send
the support report to Visilant. See [troubleshooting.md](troubleshooting.md#certificate-not-installed-or-rolled-back).

After the install, delete the `.p12` from the Downloads folder and empty the Recycle Bin.

**Replace the certificate** (lost, stolen or wrong): Visilant sends a new `.p12` and password.
Run the installer again (the release already installed, or a newer one), choose **Replace it
with a new certificate file**, pick the file and type the password. The new certificate is
checked and served before the old one is deleted; phones need no change. Away from the
hospital, do this over remote desktop to the gateway computer: there is no upload over the
network. Only a Windows administrator on the gateway computer can run the installer.

**Silent installs** (`/SILENT` or `/VERYSILENT`, for IT tools):

| Switch               | Meaning                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `/CERTFILE="<path>"` | Install or replace with this file. The password is read from the environment variable `INSIGHT_GATEWAY_CERT_PASSWORD`, never the command line. |
| `/KEEPCERTIFICATE`   | Keep the installed certificate; stops (exit code 7) if none is valid. Also what happens with no switch when a valid one is installed.          |
| `/NOCERTIFICATE`     | Development builds only; a release refuses it.                                                                                                 |

Two of these together are refused. Exit codes: 7 the installation was refused before anything changed (the certificate, or
another check such as a port in use or a link; the reason is in the install log),
10 the gateway could not be configured, 11 the new certificate was rolled back, 12 the installer
could not confirm the new certificate within 3 minutes (check Gateway Setup).

Once the certificate is served, phones and other computers reach the gateway over HTTPS only.
Plain HTTP on the gateway port answers only on the gateway computer itself, for the operator page
(`http://127.0.0.1:8080/ui`).

## Resume, support and existing installations

The wizard uses the same Visilant blue (`#3B69DB`) and white logo as the gateway dashboard.

Saved hospital settings, the created account, verification timestamps and completion
survive a page close or restart. Use **Save & test connections** to save the hospital
form; incomplete/unsaved fields and passwords are not restored. Failed connection
checks retain saved settings for correction. Configuration cannot be replaced through
the wizard after account activation. An interruption between account creation and
configuration publication requires the **same original account and password** to resume.

Use the desktop shortcut to resume setup after a successful installation.
Never delete a database, WAL or capture folder to restart setup.

**Download support report** exports a deliberate allowlist: build identity, platform,
runtime, setup timestamps, aggregate delivery counts and component health. It excludes
patient data, credentials, tokens, raw errors, DICOM files and the full configuration.
Setup checks observe the first installation period; after completion, use the dashboard
for operational queue investigation. Completion records operator attestations and
observed tests, not clinical/model validation or a blanket acceptance certificate.

The launcher owns one gateway child and starts it again after it stops: five seconds after
the first failure, then twice as long after each quick failure in a row, up to a minute, and
five seconds again after a run of a minute or more. A child exits if its launcher disappears;
gateway startup retains the existing queue recovery behavior. Task Scheduler restarts the
launcher after failure. Port 8081 also prevents a second launcher from starting another
gateway. Do not separately run `npm start` against the same installed state.

## Worklist debugging and cleanup

Sign in to the operator dashboard and open **Diagnostics → Explain this worklist** to see
why an order is missing. Refresh the phone once, then **Refresh results**. A separate
**Run gateway-only check** helps inspect the hospital response without changing screening
state. An administrator can preview and save station, procedure and modality filters;
saved filters survive restart and override those fields in the config file.
A missing order number requires the hospital MWL to supply the real imaging order ID in
Accession Number. Filter changes cannot invent that value.

## Update, repair and uninstall

**Update.** Run the newer installer. It stops the gateway, replaces the program, removes files
the new release no longer uses, and starts the gateway again. Settings, accounts and images
waiting to be sent are kept; images that were being sent are sent again after the restart.
The wizard does not reopen; the last page offers the gateway status page. The installer also
takes over a gateway installed from the ZIP with `Gateway.cmd`. While it works, the installer
window says what it is doing (checking the installed gateway, stopping it, starting it again);
starting the gateway at the end can take up to a minute. The certificate page appears on every
update: keep the installed certificate, or replace it. The last page's **Open gateway status**
is ticked.

**Repair.** Run the same installer again. It recreates a missing or disabled startup task, a
missing or wrong firewall rule, the desktop shortcut and missing or changed program files,
and lists what it repaired on its last page.

**If an update is interrupted.** After Cancel while files are copied, the installer starts
the gateway again and says so, but its files may be a mix of two releases. After a power cut
during the copy, the gateway does not start at the next boot. Either way, run the installer
again; it completes the update. Saved data is kept: the installer only protects the data folder
and writes the HTTPS certificate and its `https` setting.

**Uninstall.** Open **Settings → Apps → Installed apps**, find **InSight-Gateway** and choose
**Uninstall**. This removes the program, the startup task, both firewall rules and the desktop
shortcut, and keeps `C:\ProgramData\Visilant`. Running the installer again later reinstalls
over the kept data: the same account, settings and waiting images. Deleting the saved data is
a separate, deliberate step for test computers only: `uninstall.ps1 -Apply -PurgeData
-DataDeletionConfirmation 'DELETE GATEWAY DATA'` from the ZIP's folder or a source checkout (the
installer does not install it), in PowerShell as
administrator, after uninstalling. It permanently erases accounts, settings and unsent
photographs. Never purge a hospital gateway as a routine debugging step.

### When the installer refuses

Before it changes anything, the installer checks the computer. When something that is not
the gateway's is in the way, it stops, says that nothing was changed, and names what to do:

| Message starts with                                | What to do                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| "... is a link to ..."                             | The program or data folder is a junction or symbolic link. Replace it with a normal folder.      |
| "The task 'Visilant InSight-Gateway' runs ..."     | A different program uses the gateway's task name. Delete that task in Task Scheduler if unneeded. |
| "The firewall rule '...' allows ..."               | A rule with the gateway's name belongs to another program. Delete it if unneeded.                 |
| "This computer has InSight-Gateway v0-2026.12.06 ..."   | The installer is older than the installed gateway. Use the newer installer.                       |
| "... A development build cannot replace a release" | Use a release installer.                                                                           |
| "Port 8081 is used by ..."                         | Close the named program (often a second gateway started by hand), then run the installer again.   |
| "A gateway process (...) did not stop"             | Restart the computer, then run the installer again. The gateway was started again meanwhile.     |

## Logs and troubleshooting

### Collect support files

When something goes wrong, open **Collect support files** on the desktop and select **Yes**
when Windows asks for permission (an administrator's password may be needed). A small window
asks for the time around the problem: **From** and **To**, the last 3 days unless changed
(more than 7 days asks first, because the file may be large). Select **Collect**. After up to a
minute a message says where it saved `Visilant-support-<yyyyMMdd-HHmm>.zip` (on the Desktop
of the person who opened it) and opens the folder. Email that file to Visilant support with
what happened and the local time. It works while the gateway is stopped.

The zip holds:

- the whole `logs` folder (`*.log` and `*.txt` files only);
- the newest installer log (`Setup Log <date>.txt`) from the opening person's `%TEMP%`, the
  administrator's `%TEMP%` and `C:\Windows\Temp`, in `setup-logs\`;
- `tls-install.json`, the record of the last certificate install;
- `telemetry\telemetry-<from>-to-<to>.ndjson`: every telemetry event the gateway received or
  recorded in that window, in full, as in the [telemetry export](telemetry.md#export-for-a-site-that-stays-offline).
  Above 100 MB only the newest events are kept, and the summary says from when;
- `support-report.json`, the same report as **Download support report**, when Gateway Setup
  answers on `127.0.0.1:8081`;
- `summary.txt`: when and where it was collected, the installed release and build, the startup
  task (whether it exists, its state, last run and last result), how many gateway processes
  run, the free space on the data drive, and anything that could not be read, such as Gateway
  Setup not answering.

It never holds `config.json`, the HTTPS key or certificate file, the database file itself,
photographs or DICOM files. Telemetry events carry capture and screening IDs and AI results,
never patient names. The shortcut is removed when the gateway is uninstalled.

### The log files

Both the launcher and the gateway write to the console and to a rotating file in
`C:\ProgramData\Visilant\logs`:

- `launcher.log` records setup startup, the cause of a launcher failure (error name and
  code, or a configuration sentence), and each gateway exit with its exit code, signal and
  what the gateway wrote to its error output just before (start-up failures, fatal errors; the
  last 40 lines). When the gateway keeps stopping the same way, the repeats are logged as a
  count ("the same failure 8 times since ...") at 2, 4, 8... times instead of in full.
- `gateway.log` records the gateway's own events, including queue and DICOM failures and
  the error that stopped it. A worklist or PACS that does not answer the connection check
  is logged once when it stops answering, with the reason ("PACS unreachable since ...:"),
  and once when it answers again ("PACS reachable again after ..."), however often the
  apps check.
- `install-<date>.log` records what the installer found, decided and did, one file per
  day. When the installer cannot finish, it shows the error and the path of this file.
- `install-setup-<date>-<time>.txt` is the installer's own log, copied here at the end of
  each installation. The original is `Setup Log <date>.txt` in the installing user's `%TEMP%`.
- `firewall.log` is written only when a start repairs the firewall rule or cannot
  check it.

The folder is readable by administrators only; **Collect support files** reads it for you.

`launcher.log` and `gateway.log` rotate at 5 MB and five files of each are kept.
`install-<date>.log` and `firewall.log` are small and are not rotated; the installer log copies
are kept to the newest five. The logs contain no patient data, credentials or DICOM command lines; a path to a
DICOM file is logged as its file name only, because its folder is named after the accession
number. Do not delete the data folder to clear logs.

## Build the Windows installer

The installer and the ZIP are built from the source repository on a Windows x64 computer.
From a clone, `windows\setup.ps1` builds them and runs the installer in one step;
`windows\package.ps1` builds only. Both are described in the repository's
`docs/windows-setup.md` and `docs/development.md`. Building needs Inno Setup 6, which
`setup.ps1` downloads.

A build of a commit tagged `gateway-v0-YYYY.MM.DD` (the release date) is release
`v0-YYYY.MM.DD`; a later release the same day adds `-2` to `-9`. Any other build is a
development build, `dev-<commit>`, which cannot replace a release.

The installer ships portable DCMTK and ImageMagick, `node.exe` with its `LICENSE`, and the
gateway's production dependencies built for Windows. The packager test-converts a JPEG
with the bundled ImageMagick before it builds, and step 1 of the setup wizard converts one
on the site computer. It does not build or package an APK.

Test a new installer on a different, clean Windows computer before sending it to a site:
the build computer already has the tools on `PATH`, which would hide a problem in how the
gateway finds its own. Verify redistribution terms for the supplied tool distributions.
