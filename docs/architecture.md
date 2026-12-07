# Architecture

This page explains how the gateway is built, so that you can find the code for any
behaviour and know where a change belongs.

## The big picture

The gateway is one Node.js process. It has an HTTP server for the phone (and an HTTPS one
when a certificate is configured) and a background
worker for the PACS. Both use the same SQLite database. All DICOM network work and file
conversion is done by calling the DCMTK and ImageMagick command-line tools.

```mermaid
flowchart TB
    subgraph http["HTTP (presentation)"]
        C1["WorklistController<br/>GET /worklist"]
        C2["CaptureController<br/>POST /captures"]
        C3["ScreeningController<br/>/screenings"]
        C4["Health, auth, operator page,<br/>diagnostics, setup"]
    end
    subgraph app["Services (application)"]
        WS["WorklistService"]
        CS["CaptureService"]
        SS["ScreeningService"]
        SW["SyncWorker<br/>(timer)"]
        RS["RetentionService"]
        RP["ReportService"]
    end
    subgraph infra["Adapters (infrastructure)"]
        WC["WorklistClient<br/>findscu + dcm2json"]
        DB["DicomBuilder<br/>magick + img2dcm"]
        ST["DicomStoreClient<br/>storescu"]
        REPO["Repositories<br/>TypeORM / SQLite"]
        DISK["LocalDiskStorage"]
        PDF["ReportPdfRenderer<br/>pdfkit"]
    end
    C1 --> WS --> WC
    WS --> SS
    C2 --> CS --> DB
    CS --> REPO
    CS --> DISK
    C3 --> SS --> REPO
    SW --> ST
    SW --> REPO
    SW --> RS --> DISK
    C3 --> RP --> PDF
    CS --> RP
    RP --> DB
    RP --> REPO
    RP --> DISK
```

## Layers

The code follows **controller → service → repository**. Keep to it when you add code.

| Layer | Folder | Does | Does not |
|---|---|---|---|
| Controller | `src/presentation/controllers/` | Receives the HTTP request, gets a validated DTO, calls a service, returns the result | Contain business rules or touch the database |
| Service | `src/application/services/` | All business rules: what to query, what to store, when to retry | Know about HTTP |
| Repository | `src/infrastructure/database/repositories/` | Read and write the database | Decide anything |
| DICOM adapters | `src/infrastructure/dicom/` | Run the DCMTK tools and report what they said | Decide anything |

Classes get their dependencies through the constructor (TypeDI injects them by type). Four
values are made at start-up and injected by token instead: the config, the logger, the
database and the diagnostics recorder (`src/tokens.ts`).

## Folder map

| Path | What is there |
|---|---|
| `src/index.ts` | Start-up: load config, open the database and run migrations, recover interrupted sends, record telemetry start-up, start the HTTP server and the timers |
| `src/config/` | `config.json` schema and loader. The process will not start with an invalid config |
| `src/domain/assessment.ts` | Format of the optional AI result that the phone sends |
| `src/domain/report.ts` | Format of the screening report result that the phone sends |
| `src/application/dto/` | Request and response shapes, with validation rules |
| `src/application/services/` | Business logic (see below) |
| `src/infrastructure/dicom/` | Worklist query, DICOM file build, C-STORE, C-ECHO, DICOM tag and code constants |
| `src/infrastructure/database/` | Entities, repositories, TypeORM data source |
| `src/infrastructure/storage/` | Where `.dcm` files are written on disk |
| `src/infrastructure/image/jpeg.ts` | Reads the JPEG header (baseline or progressive, EXIF rotation) |
| `src/infrastructure/report/` | Renders the screening report PDF (pdfkit) |
| `src/infrastructure/diagnostics/` | Optional timing recorder used for performance investigation |
| `src/infrastructure/logger/` | Logger: console, plus a rotating file when `GATEWAY_LOG_DIR` is set |
| `src/tokens.ts` | Injection tokens for the values made at start-up |
| `src/infrastructure/telemetry/` | HTTP client for the central telemetry store |
| `src/presentation/` | HTTP server, controllers, error handling, the operator web page (`ui/`) |
| `src/setup/` | Windows setup wizard on port 8081 and the launcher that supervises the gateway |
| `src/cli/manage-users.ts` | `npm run users` |
| `src/cli/support-telemetry.ts` | Telemetry for a time window, for **Collect support files** |
| `migrations/` | Generated database migrations. They run automatically at start-up |
| `windows/` | PowerShell scripts: `setup.ps1` (one command from a clone to the setup wizard), and the scripts that build, install and run the Windows bundle |
| `dev/` | Local test PACS, worklist seeding, end-to-end test, the sample report script |
| `tests/` | Jest tests |

### Services

| Service | Responsibility |
|---|---|
| `WorklistService` | Runs the C-FIND, turns each response into a worklist row, drops rows that cannot be used, hides orders that are already complete |
| `CaptureService` | Accepts one photograph: checks it against its screening, works out the series and UIDs, builds the DICOM file, adds a `PENDING` row |
| `ScreeningService` | A *screening* is the set of photographs for one order. It tracks when every photograph is in the PACS (`COMPLETED`) and lets an operator release a screening that cannot finish |
| `SyncWorker` | Sends `PENDING` captures to the PACS in batches of 10: as soon as one is accepted (`send_immediately`) and every `sync_interval_seconds`, with exponential back-off |
| `RetentionService` | Under `retention: KEEP`, after each delivery and once at start-up, deletes sent `.dcm` files beyond the newest `retention_keep_count`. (`DELETE_ON_SENT` is handled in `SyncWorker`.) Under both settings it holds the two photographs a waiting screening report needs |
| `ScreeningExpiry` | Releases screenings that have had no activity for `screening_expiry_days` |
| `ReportService` | Takes the screening report result from the phone, checks it against the captures, renders the PDF, wraps it as Encapsulated PDF and queues it for the PACS. See [report.md](report.md) |
| `ReportWorker` | At start-up and every five minutes, looks again at every report still waiting: finishes one interrupted by a power cut, retries a failed build when it is due, cancels one whose screening was released. With `report.send_to_pacs` off it also takes unsent reports out of the queue |
| `HealthService` | `GET /health` |
| `AuthService`, `SecretService` | Sign-in, JWT tokens, signing secrets stored in SQLite |
| `DicomPreviewService` | Preview image and tags for the operator page |
| `SetupVerificationService` | Records the evidence and completion of the setup wizard's final test. The wizard itself is `src/setup/SetupService.ts` |
| `WorklistSettingsService` | Worklist filters saved from the dashboard (`worklist.filters.v1` in SQLite), applied over `config.json` at start-up |
| `WorklistDiagnosticsService` | The worklist diagnostics and the support report |
| `DiagnosticsService` | Turns the timing recorder on and off; lists, summarises and zips recorded segments |
| `SystemService` | `/system/config` and the five-second resource samples behind `/system/device` |
| `TelemetryService` | Writes phone telemetry and the gateway's own events into the `telemetry_event` outbox; export. See [telemetry.md](telemetry.md) |
| `TelemetryLifecycle` | `gateway.started`, a heartbeat every minute, `gateway.stopped`, and `gateway.unclean_shutdown` after a power cut |
| `TelemetryPushWorker` | Every minute, pushes unsent telemetry to central, with exponential back-off |
| `TelemetryOutbox` | Every 10 minutes, deletes sent telemetry past the size or age cap, never an unsent row; decides what is still stored when the unsent caps or the free-disk floor are passed |

## A worklist request

1. The phone calls `GET /worklist`.
2. `WorklistService` asks `WorklistClient` for the worklist. The client runs `findscu -W`
   with the configured filters and writes each response to a temporary folder.
3. Each response file is converted to JSON with `dcm2json`, and the folder is deleted.
4. Each response becomes one row per scheduled step. Rows without an accession number or
   a patient ID are dropped and counted in the log.
5. `ScreeningService` removes orders that already have a completed screening and adds the
   delivery status of any screening in progress.
6. The rows go back to the phone. Nothing from the worklist is stored.

Details: [worklist.md](worklist.md).

## A photograph

```mermaid
sequenceDiagram
    participant P as Phone
    participant G as Gateway
    participant D as Disk + SQLite
    participant A as PACS
    P->>G: POST /screenings (order + list of capture IDs)
    P->>G: POST /captures (JPEG + worklist row), Idempotency-Key
    G->>G: JPEG → upright baseline JPEG (magick, only if needed)
    G->>G: JPEG → DICOM OP object (img2dcm)
    G->>D: write .dcm, insert row PENDING
    G-->>P: 200 accepted (capture ID, UIDs)
    loop on accept (send_immediately) and every sync_interval_seconds
        G->>D: claim PENDING rows → SENDING
        G->>A: C-STORE (storescu)
        A-->>G: success
        G->>D: SENT
    end
    P->>G: GET /screenings/:id
    G-->>P: COMPLETED when every capture is SENT
```

Important points:

- The DICOM file is built **when the photograph arrives**, not when it is sent. The patient
  details from the worklist go into the file and never into the database. A retry is just
  a resend of a finished file.
- The phone sends an `Idempotency-Key` with every upload. A repeat returns the first result,
  so a network retry never makes a second image.
- "Accepted" (HTTP 200 from `POST /captures`) only means the file is saved on the gateway. Only a successful
  C-STORE makes a capture `SENT`.

Details: [dicom-output.md](dicom-output.md).

## A screening report

The phone decides the referral and shows it. The gateway only prints what it is sent.

```mermaid
sequenceDiagram
    participant P as Phone
    participant G as Gateway
    participant D as Disk + SQLite
    participant A as PACS
    P->>G: POST /screenings
    P->>G: PUT /screenings/:id/report (the result the operator saw)
    G->>D: row WAITING, result file
    G-->>P: 200 report state WAITING
    P->>G: POST /captures (each photograph)
    Note over G: last declared capture accepted
    G->>G: check the result against the two white-light captures
    G->>G: render PDF (pdfkit), wrap as Encapsulated PDF (dcmencap)
    G->>D: .pdf and .dcm, queue row kind REPORT, report row FILED
    G->>A: C-STORE, through the same queue as the photographs
```

- The report is not one of the screening's declared captures. `COMPLETED` never waits
  for it, and a report that fails never touches the images.
- The result holds the patient's name, so it is a file under `storage_root`, never a
  database value. It is deleted as soon as the PDF exists.
- The PDF and the DICOM file are named from the screening ID and the SOP Instance UID is
  derived from it. Building the report again after a power cut gives the same object.

Details: [report.md](report.md).

## Capture states

```mermaid
stateDiagram-v2
    [*] --> PENDING: photograph accepted
    PENDING --> SENDING: worker claims it
    SENDING --> SENT: PACS confirms C-STORE
    SENDING --> PENDING: send failed, retry later
    SENDING --> FAILED: max_send_attempts reached
    SENDING --> FAILED: .dcm file missing
    FAILED --> PENDING: operator presses Retry
    SENT --> PENDING: Retry (sends again, same SOP Instance UID)
    SENDING --> PENDING: gateway restarted mid-send
```

Retry does not reset the attempt count. A capture that reached `max_send_attempts` gets
one more attempt per Retry.

## Built for an unattended computer

Nobody watches the gateway computer. The design assumes power cuts, a PACS that is away for
hours and no one on site to fix things.

- Everything that matters is in SQLite. Nothing important is kept only in memory.
- At start-up, rows left in `SENDING` go back to `PENDING`.
- A `.dcm` file is never deleted before the PACS has confirmed it.
- A screening report that was waiting or half built when the power went is finished at
  the next start.
- Database migrations run at start-up and must be safe to run on a centre's existing data.
- Error messages must say what failed and what to do, because the log is the only
  diagnosis anyone gets.
