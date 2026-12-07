# Gateway configuration

The service and user CLI read `config.json` by default. `GATEWAY_CONFIG` selects another
file. Startup validates required fields, rejects unknown keys, and fails on invalid
configuration. Paths resolve relative to the process working directory.

[`config.example.json`](../config.example.json) is a hospital/Windows template whose
paths, hosts, AE titles, centre code, and procedure ID need site-specific values. For
local development, copy it to `config.json` and point `mwl` and `store` at the Compose
archive: both `localhost:11112`, with called AE `WORKLIST` for `mwl` and `DCM4CHEE` for
`store`. Remove `mwl.requested_procedure_id` (the example `REPLACE_ME` matches nothing)
and use `"scheduled_station_ae": "VISILANT"`. See [development.md](development.md#2-first-run-from-source).

## Settings

| Key                     | Default / purpose                                                                                                                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `centre_code`           | Required; identifies the centre in authentication tokens and, with `mwl.called_ae`, forms the screening `source_scope`. Changing either on a live gateway starts a new scope; see [api.md](api.md#source-scope).                                                                                                                                        |
| `listen_port`           | `8080`                                                                                                                                                                                                                                                                                                                                                  |
| `storage_root`          | Required; local DICOM storage directory.                                                                                                                                                                                                                                                                                                                |
| `database_path`         | Required; gateway SQLite file.                                                                                                                                                                                                                                                                                                                          |
| `retention`             | `KEEP` (default) retains the newest `retention_keep_count` sent files and prunes older ones; `DELETE_ON_SENT` removes each file once the PACS acknowledges it.                                                                                                                                                                                          |
| `retention_keep_count`  | `10`; positive integer, used only under `KEEP`.                                                                                                                                                                                                                                                                                                         |
| `study_uid_root`        | Required; UID root used for derived study/series/SOP identifiers.                                                                                                                                                                                                                                                                                       |
| `sync_interval_seconds` | `30`; gateway queue worker interval.                                                                                                                                                                                                                                                                                                                    |
| `send_immediately`      | `true`; trigger delivery when a capture is accepted.                                                                                                                                                                                                                                                                                                    |
| `max_send_attempts`     | `20`; park unsuccessful deliveries as `FAILED` after this many attempts.                                                                                                                                                                                                                                                                                |
| `screening_expiry_days` | `7`; release a screening that cannot finish (images missing or a capture `FAILED`) after this many days with no activity, so its order returns to the worklist. Nothing is deleted. `0` disables expiry.                                                                                                                                                |
| `mwl`                   | Required DICOM worklist connection.                                                                                                                                                                                                                                                                                                                     |
| `store`                 | Required DICOM archive connection.                                                                                                                                                                                                                                                                                                                      |
| `telemetry`             | Optional; on with the defaults when absent. See [Telemetry](#telemetry).                                                                                                                                                                                                                                                                                |
| `https`                 | Optional; serve HTTPS to the phones. Plain HTTP on the network only when absent. See [HTTPS](#https).                                                                                                                                                                                                                                                   |
| `report`                | Optional. `report.send_to_pacs` (`true`): send each screening report PDF to the PACS as an Encapsulated PDF object. `false` keeps the PDFs on the gateway only, for a site whose PACS refuses that SOP class; nothing removes them then, and reports still queued or `FAILED` are taken out of the queue at the next start. See [report.md](report.md). |

Each DICOM connection requires `host`, positive integer `port`, `called_ae` (the remote
AE), and `calling_ae` (this gateway). AE titles are limited to 16 characters.
Keep worklist and archive connections separate even when they share a host.

Optional worklist matching keys. Set at least one; with none the gateway logs an
unfiltered-worklist warning at start-up. How to choose: [worklist.md](worklist.md#the-three-filters).

- `requested_procedure_id`: Requested Procedure ID (0040,1001), when the HIS uses one fixed code for this exam type.
- `modality`: Modality (0008,0060) in the scheduled step, for example `OP`; omit to match any modality.
- `scheduled_station_ae`: Scheduled Station AE Title (0040,0001); limits results to orders scheduled for this device.

Optional `mwl.vision`: which worklist tags carry visual acuity, absent by default (rows then
carry no VA or BCVA). Either any of `va_od`, `va_os`, `bcva_od`, `bcva_os`, each a tag
`GGGG,EEEE` (or `0040,0100[0].GGGG,EEEE` inside the scheduled step), or `text_tag` (a tag)
with `pattern` (a regular expression, at most 512 characters, whose named groups are among
those four). Mixing the two shapes, an empty `vision`, `text_tag` without `pattern` or the
reverse, a pattern that does not compile or a group with another name stops start-up with
the reason. Shapes and value normalisation: [worklist.md](worklist.md#vision-fields).

In `config.json`, `requested_procedure_id` and `scheduled_station_ae` are at most 16
characters. `requested_procedure_id` and `modality` must not be empty strings: an empty
string stops the gateway from starting. Omit the key instead.

## HTTPS

When `https` is present, the gateway serves the API over HTTPS on `https.port`, on every network
interface. Plain HTTP on `listen_port` then listens on `127.0.0.1` only: the operator page opened on
the gateway computer (`http://127.0.0.1:8080/ui`) and Gateway Setup's checks keep working, and
nothing on the network reaches the gateway without HTTPS. Without `https`, plain HTTP listens on
every interface as before.

| Key               | Default / purpose                                                                |
| ----------------- | -------------------------------------------------------------------------------- |
| `https.port`      | `8443`; 1 to 65535. Cannot be `listen_port` or 8081.                             |
| `https.cert_path` | Required; the gateway certificate, a PEM file in the data folder's `tls` folder. |
| `https.key_path`  | Required; its private key, a PEM file in the same folder.                        |

```json
"https": {
  "port": 8443,
  "cert_path": "C:\\ProgramData\\Visilant\\tls\\gateway-3f9a1c0b7d2e4a65.pem",
  "key_path": "C:\\ProgramData\\Visilant\\tls\\gateway-3f9a1c0b7d2e4a65.key"
}
```

- The Windows installer writes this block: it names the pair in `tls\` after the
  certificate's fingerprint and points both paths at it. Do not edit the paths by hand on an
  installed gateway. Installing the certificate:
  [windows-gateway.md](windows-gateway.md#https-certificate).
- When the installer has staged a certificate before Gateway Setup ran, Gateway Setup's
  **Activate** adds this block with the staged pair.
- A pair copied by hand (for example `gateway.pem` and `gateway.key` from the ZIP instructions
  of earlier releases) keeps working: the paths may name any file in `tls\`.
- After a new certificate is installed, the launcher checks that the gateway serves it on
  `https.port`. When it does not (the port is taken, the gateway stops, or it does not answer
  within 2 minutes), the launcher puts the previous `config.json` and certificate back and
  starts the gateway again.
- The gateway reads both files at start-up. If a file is missing, or the key does not belong
  to the certificate, the gateway does not start, and the log names the file.
- The app accepts only a certificate issued by Visilant for the name `gateway.visilant`. The
  IP address is not checked, so the gateway can change its IP without a new certificate.

## Telemetry

Phone and gateway telemetry, kept in SQLite and pushed to the central store. What it
records and how the push works: [telemetry.md](telemetry.md).

| Key                          | Default / purpose                                                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `telemetry.enabled`          | `true`. Off: `POST /telemetry/events` answers 204 and stores nothing (an oversized or malformed body is still 413 or 400), the gateway writes no events of its own, and nothing is pushed.                                                                                                         |
| `telemetry.site_id`          | Required with `central_url`: the vision centre ID, 1 to 64 letters, digits, `_` or `-`. Every record carries it; without it, records carry `centre_code` when that is 1 to 64 letters, digits, `_` or `-`, else `unset`. The gateway will not start with `central_url` and no `site_id`.           |
| `telemetry.central_url`      | The central receiver, `http` or `https`, without `/v1/telemetry/batch`. Set it together with `central_token`. Without both, nothing is pushed and rows wait in the outbox.                                                                                                                         |
| `telemetry.central_token`    | This gateway's bearer token for central. Shown as `(set)` by `GET /system/config`.                                                                                                                                                                                                                 |
| `telemetry.max_outbox_mb`    | `1024`. While the database file is larger, sent rows are deleted oldest first. With `central_url`, unsent rows are never deleted; once they alone pass it, events sent without sign-in and `device.health` are dropped. Without `central_url`, rows are deleted sent or not, oldest written first. |
| `telemetry.max_unsent_mb`    | `2048`, at least `max_outbox_mb`. With `central_url`: once unsent rows pass it, only the gateway's own lifecycle events are stored.                                                                                                                                                                |
| `telemetry.min_free_disk_mb` | `1024`. With less free disk than this, no telemetry is stored, so captures keep room.                                                                                                                                                                                                              |
| `telemetry.retention_days`   | `90`. Sent rows older than this are deleted; without `central_url`, every row the gateway received longer ago than this.                                                                                                                                                                           |

The `gateway_id` that tells apart two gateways at one site is generated, not configured:
it is kept in the database (`setting` key `telemetry.gateway_id`).

## Change worklist filters in the dashboard

An administrator can open **Diagnostics → Explain this worklist** at `/ui`, edit the
station AE, procedure ID and modality, and **Preview these filters** before saving.
Empty fields remove filters. The dashboard accepts printable ASCII values up to 16
characters and trims surrounding spaces. A preview never changes the saved settings.

**Save filters** takes effect on subsequent worklist requests, without restarting the
gateway. It persists all three fields together in SQLite as `worklist.filters.v1`.
These values override the three filters from `config.json` at startup; `/system/config`
shows the effective configuration. Other settings still come from the config file.
**Restore config-file filters** removes the override and uses the file values loaded at
startup. To pick up later edits to that file, restart the gateway as well.

Two dashboard sessions cannot overwrite each other's changes silently: a stale save
returns 409 and must be reloaded. A failed database write leaves the active settings
unchanged. Damaged saved filters stop startup rather than silently broadening the worklist.
Only administrators can preview alternative filters, save them, reset them or inspect
the incoming worklist records. Operators can run a check, read the check history and see
the current filters.

The same page has **Vision fields**: the `mwl.vision` mapping, edited, previewed and
restored the same way. A save is kept in SQLite as `worklist.vision.v1` and overrides
`mwl.vision` at start-up; saving all fields empty turns the file's mapping off. **Restore
config-file vision fields** removes the override. A damaged saved value stops start-up
rather than reading acuity from tags nobody chose.

These controls change matching keys. They do not supply a missing Accession Number or
map a patient identifier into an order identifier. An alternate order-ID mapping requires
AEH to confirm the exact input tag and its unique-per-order meaning first.

## Environment

| Variable                                                                                                                                  | Purpose                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GATEWAY_CONFIG`                                                                                                                          | Config file path; service and user CLI.                                                                                                                                                    |
| `DATABASE_PATH`                                                                                                                           | Migration CLI database path; default `data/gateway.db`. Does not override service config.                                                                                                  |
| `LOG_LEVEL`                                                                                                                               | Logger level; default `info`.                                                                                                                                                              |
| `IMG2DCM_BIN`, `DCM2JSON_BIN`, `ECHOSCU_BIN`, `FINDSCU_BIN`, `STORESCU_BIN`, `DCMDUMP_BIN`, `DCMODIFY_BIN`, `DCMENCAP_BIN`, `PDF2DCM_BIN` | DCMTK executable overrides; otherwise resolved on PATH. The screening report needs `dcmencap`, or `pdf2dcm` on an older DCMTK.                                                             |
| `MAGICK_BIN`                                                                                                                              | ImageMagick executable override; otherwise `magick` on PATH.                                                                                                                               |
| `GATEWAY_DIAGNOSTICS_DIR`                                                                                                                 | Force gateway diagnostics on, in the selected directory. The operator page cannot turn it off. Without it, recordings turned on from the operator page go to `<storage_root>/diagnostics`. |
| `GATEWAY_LOG_DIR`                                                                                                                         | Write log files here as well as the console. Unset means console only.                                                                                                                     |
| `GATEWAY_SETUP_DIR`                                                                                                                       | Setup wizard data folder. Default: `%ProgramData%\Visilant` on Windows (`windows/run.ps1` also sets it explicitly), `data/setup` on other platforms.                                       |
| `GATEWAY_SETUP_TOKEN`                                                                                                                     | Set by the setup launcher; do not set it by hand. Enables `/setup-progress` and setup observation.                                                                                         |
| `GATEWAY_BUILD_ID`                                                                                                                        | Set by `windows/run.ps1`; do not set it by hand. Shown in the worklist support report and the setup report.                                                                                |
| `GATEWAY_MANAGED_STARTUP`                                                                                                                 | Set by `windows/run.ps1`; do not set it by hand. Makes setup require an observed restart of the computer.                                                                                  |

## Accounts and secrets

Create operators with `npm run users -- add <email> <username>`; add `--admin` for an
administrator. Omitting `--password` generates a password and prints it once. Use
`npm run users -- passwd <email>` to reset it (it takes `--password` too).
`npm run users -- list` prints how many accounts exist. The gateway keeps accounts locally.

JWT signing secrets are generated on first use and stored in SQLite. They persist
across restarts. Include the database when backing up gateway state; queued DICOM
files and the database must be kept consistent. Do not distribute shared signing secrets.

Patient data and credentials must never enter git, the database or the logs; see
[`../CONTRIBUTING.md`](../CONTRIBUTING.md). Read [dicom-output.md](dicom-output.md#retention) before changing retention.
