# Troubleshooting

Problems seen at sites, what causes them, and how to fix them. Commands are for
**PowerShell as administrator** on the gateway computer unless noted.

## Where to look first

| What | Where |
|---|---|
| Gateway log | `C:\ProgramData\Visilant\logs\gateway.log` |
| Launcher log (start-up, crashes) | `C:\ProgramData\Visilant\logs\launcher.log` |
| Installer runs | `C:\ProgramData\Visilant\logs\install-<date>.log` |
| Config | `C:\ProgramData\Visilant\config.json` |
| Installed program | `C:\Program Files\Visilant\InSight-Gateway` |
| Health check | `http://127.0.0.1:8080/health` in a browser on the gateway computer |
| Operator page | `http://127.0.0.1:8080/ui` |

For missing worklist orders, use **Diagnostics → Explain this worklist** in the operator
page first. It distinguishes missing order numbers, missing patient IDs, conversion loss,
local completion filtering and a query that returned no matches. Administrators can
preview and save the three worklist filters there, or select **Inspect incoming records**
to view actual identifiers and rejected datasets from a fresh query. Patient values are
temporary and excluded from support exports. [Worklist debugging](worklist.md#explain-an-empty-worklist-in-the-dashboard)
explains the workflow and the support summary download.

Search the gateway log:

```powershell
Select-String -Path "$env:ProgramData\Visilant\logs\gateway.log" -Pattern "failed" | Select-Object -Last 20
```

In Command Prompt (not PowerShell) use `findstr`:

```bat
findstr /c:"failed" "%ProgramData%\Visilant\logs\gateway.log"
```

Restart the gateway:

```powershell
Stop-ScheduledTask -TaskName "Visilant InSight-Gateway"; Start-ScheduledTask -TaskName "Visilant InSight-Gateway"
```

**Never delete `C:\ProgramData\Visilant` or anything in it** to "start again". It holds
the config, the accounts and every photograph that has not reached the PACS yet.

## "capture could not be read as a JPEG image"

**Seen on the phone** after a photograph, with "Submission failed".

**Log line:**
`DICOM JPEG normalise failed: magick.exe: RegistryKeyLookupFailed 'CoderModulesPath'`

**Cause.** The ImageMagick in the bundle is a copy of an *installed* ImageMagick, not the
portable build. An installed copy finds its JPEG module through Windows registry keys that
its installer wrote. On the gateway computer those keys do not exist, so every conversion
fails. `magick -version` still works, which is why the old setup check passed. Most phone
photos have an EXIF rotation and need conversion, so most uploads fail.

**Fix.** Tell ImageMagick where its modules are. Current bundles do this in `run.ps1`.
For an older installation:

1. Test:
   ```powershell
   $im="$env:ProgramFiles\Visilant\InSight-Gateway\runtime\imagemagick"; $env:MAGICK_CODER_MODULE_PATH="$im\modules\coders"; $env:MAGICK_FILTER_MODULE_PATH="$im\modules\filters"; $env:MAGICK_CONFIGURE_PATH=$im; & "$im\magick.exe" logo: "$env:TEMP\vtest.jpg"; & "$im\magick.exe" "$env:TEMP\vtest.jpg" -auto-orient "$env:TEMP\vtest2.jpg"; dir "$env:TEMP\vtest2.jpg"
   ```
   It must list `vtest2.jpg` with no red error.
2. Open `run.ps1`:
   ```powershell
   notepad "$env:ProgramFiles\Visilant\InSight-Gateway\run.ps1"
   ```
3. The end of the file must be exactly this. The three `MAGICK_..._PATH` lines go
   **after** the `MAGICK_BIN` line and **before** the line that starts `node.exe`.
   `exit $LASTEXITCODE` must be the last line, on its own:
   ```powershell
   $env:MAGICK_BIN = Join-Path $PSScriptRoot 'runtime\imagemagick\magick.exe'
   $env:MAGICK_CODER_MODULE_PATH = Join-Path $PSScriptRoot 'runtime\imagemagick\modules\coders'
   $env:MAGICK_FILTER_MODULE_PATH = Join-Path $PSScriptRoot 'runtime\imagemagick\modules\filters'
   $env:MAGICK_CONFIGURE_PATH = Join-Path $PSScriptRoot 'runtime\imagemagick'
   & (Join-Path $PSScriptRoot 'runtime\node.exe') (Join-Path $PSScriptRoot 'application\build\src\setup\launcher.js')
   exit $LASTEXITCODE
   ```
4. Save, restart the gateway, and press **Try Again** on the phone.

Current gateways also answer this fault with HTTP 500, not 400, so the phone keeps the
photograph and retries by itself. Step 1 of the setup wizard now converts a real JPEG,
so the fault shows before the first patient.

## Connection test fails in the setup wizard

The wizard sends a DICOM C-ECHO to each server and shows one short sentence. The server's
own words are in `C:\ProgramData\Visilant\logs\launcher.log`, on a line starting
`DICOM C-ECHO failed:`. Both AE-title rejections give the same sentence in the wizard;
only the log tells them apart.

| Wizard says | `launcher.log` says | Cause | Fix |
|---|---|---|---|
| `cannot reach <host>:<port>, check address and firewall` | `timed out`, or `Connection refused` | Wrong address or port, or a firewall blocks it | Check host and port with IT. Test from the gateway computer: `Test-NetConnection <host> -Port <port>` |
| `Worklist server refused the AE title…` or `PACS refused the AE title…` | `Called AE Title Not Recognized` | Wrong hospital AE title | Get the exact AE title from IT. It is case-sensitive |
| The same sentence | `Calling AE Title Not Recognized` | The server does not know the gateway | IT must register the gateway AE title (`VISILANT`) **and the gateway computer's IP address** on that server |
| `The DICOM tool is missing. Reinstall the complete Windows bundle.` | `not found` | A DCMTK tool is missing | Reinstall the complete bundle |
| `Check the server address, port, AE titles and firewall with IT, then retry.` | Anything else | Not recognised | Read the log line and send it to support |

## C-ECHO works, but images do not reach the PACS

A C-ECHO proves only that the server answers. Storing can still be refused.

- Look in the gateway log for `C-STORE failed:` and the PACS's own message.
- Many archives accept C-ECHO from anyone but C-STORE only from known AE titles. IT must
  allow `VISILANT` to **store**.
- Some archives refuse the Ophthalmic Photography SOP class or JPEG Baseline transfer
  syntax unless it is enabled. The PACS administrator can check this.
- Failed images retry for a while and then show as `FAILED` on the operator page. After
  the cause is fixed, press **Retry** there. Each Retry gives one more attempt.

## The screening report is not in the PACS

The photographs of a screening arrive, but its report PDF does not. On the operator page,
open the study under **Captures**: the report's state is at the bottom. A report that was
queued also has its own row under **Queue**, marked `report`. The **Screenings** page
shows the state too, but only while the screening itself is unfinished.
`GET /screenings/<id>` shows the same under `report`. Every state and reason is explained
in [report.md](report.md#report-status).

| State | What it means | What to do |
|---|---|---|
| no report at all | The phone sent none: an older app, or one eye had no usable AI result | Nothing on the gateway |
| `Waiting for images` | Not every image of the screening has reached the gateway | Wait for the phone to upload. If it never will, release the screening |
| `Failed (delivery_failed)` | The PACS refused the PDF. Look in the log for `C-STORE failed:` near the report's capture ID | Many archives must be told to accept **Encapsulated PDF Storage** (`1.2.840.10008.5.1.4.1.1.104.1`). Ask the PACS administrator, then press **Retry** on the report's row under **Queue**. If the PACS will never accept it, set `"report": { "send_to_pacs": false }` in `config.json` and restart: reports are then kept on the gateway, the failed ones too, and `/health` recovers |
| `Failed (render_failed)` | The gateway tried for about eight hours and could not build the PDF. The log has `report build attempt` lines with the cause | `dcmencap not found` or `pdf2dcm not found`: the DCMTK folder of the bundle is incomplete, reinstall the complete bundle. An ImageMagick message: see the section on JPEG images above |
| `Rejected (...)` | The result from the phone did not match the images on the gateway | Send the reason and the screening ID to support. The images are not affected |
| `Kept on gateway` | `report.send_to_pacs` is `false` | Download the PDF from the study under **Captures** |

A failed report shows in `/health` like a failed image (`1 captures need attention`). It
never holds back the images or the screening.

## The phone shows no patients, or the wrong patients

- **No patients:** a filter is too strict, or the orders are not scheduled for this
  device. Run the `findscu` test in [worklist.md](worklist.md#test-the-worklist-by-hand)
  without filters, then add one filter at a time.
- **Every patient in the hospital:** no filter is set. The log says
  `No worklist filter is set`. Set `scheduled_station_ae` (best), `modality` or
  `requested_procedure_id`, in **Diagnostics → Explain this worklist** or in `config.json`
  (filters saved in the dashboard override the file; see
  [configuration.md](configuration.md#change-worklist-filters-in-the-dashboard)).
  How to choose: [worklist.md](worklist.md#the-three-filters).
- **Fundus patients appear:** the filter is `modality = OP`, which fundus cameras also use.
  Use a station filter instead.
- **An order disappears after use:** this is expected. Orders with a completed screening
  are hidden.
- **Log says `skipped N entries missing an accession number or patient ID`:** the HIS sends
  orders without these fields. The gateway cannot file a photograph without them. Ask IT
  to fill them.

## The phone cannot reach the gateway

- The phone must be on the same network as the gateway computer and use its LAN address
  (shown in the setup wizard), never `localhost`.
- The installer opens TCP port 8080 for the local subnet in Windows Firewall. If the phone
  is on another subnet or VLAN, IT must allow it.
- Ask IT to reserve the gateway computer's IP address, so that it does not change after a
  restart.

## The gateway does not start

Read `launcher.log`. The usual causes:

- **Invalid config.** The gateway refuses to start with an invalid `config.json`, and the log
  names the key. Unknown or misspelt keys are errors.
- **Port 8081 in use.** Another setup window or launcher is running. Close it.
- **Port 8080 in use, or another start-up failure of the gateway itself.** `launcher.log`
  only repeats `Gateway stopped with exit code 1 … Retrying in five seconds` and does not
  give the reason, because the gateway writes it to its own error output, which the
  startup task does not keep. Check the port with `Get-NetTCPConnection -LocalPort 8080`.
- **`telemetry.site_id`.** Telemetry is on (`telemetry.enabled: true`) and `site_id` is
  missing, empty or malformed. `launcher.log` shows
  `Gateway config is invalid: telemetry.site_id: ...` when the launcher starts; run from
  source, the same text is on the console. Add the vision centre ID, or set `enabled` to
  `false`.

## Telemetry does not reach central

Look for these in the gateway log. Details: [telemetry.md](telemetry.md).

- **`telemetry push failed: central answered HTTP 401`** (or 403). `telemetry.central_token`
  is wrong for this gateway. Rows stay in the outbox and are sent once it is fixed.
- **`telemetry push failed: could not reach central (ENOTFOUND)`**, `ECONNREFUSED` or
  `TIMEOUT`. The gateway has no internet, or `telemetry.central_url` is wrong. Nothing is
  lost; the gateway retries every few minutes, at most every 30 minutes.
- **`telemetry outbox: unsent events are over telemetry.max_outbox_mb`** (or
  `max_unsent_mb`). Central has not confirmed anything for a long time. Some events are
  being dropped; see [telemetry.md](telemetry.md#outbox-size). Fix the connection, or
  download `GET /telemetry/export` as an admin and send the file to support.
- **`telemetry: less than 1024 MB free on the gateway's disk`**. No telemetry is stored
  until there is more space. Captures are not affected, but free disk space soon.
- **`the previous run ended without a clean shutdown`**. A warning, not a fault: the
  gateway lost power or was killed. It is recorded as `gateway.unclean_shutdown`.

## Updating an installed gateway

Running `Gateway.cmd` from a newer bundle does **not** update an installed gateway. It
only reopens and repairs the existing one, so that it never overwrites a working site by
accident. To apply a fix to an installed gateway, replace the changed files under
`C:\Program Files\Visilant\InSight-Gateway` by hand while the task is stopped, keep
`C:\ProgramData\Visilant` untouched, and restart. A proper upgrade command is not yet
built.
