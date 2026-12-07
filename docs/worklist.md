# The worklist

This page explains how the gateway gets the list of patients from the hospital, which
DICOM tags it sends and reads, and how to change the filters.

## What a modality worklist is

A hospital information system (HIS) or radiology information system (RIS) creates an
**order** when a doctor requests an imaging exam. It publishes scheduled orders on a
**Modality Worklist (MWL) server**. An imaging device asks that server "which orders are
waiting for me?" with a DICOM **C-FIND** query, and receives one response per order.

Each response has the patient details, an **accession number** (the order number), a
**Study Instance UID** (the study the images must go into), and a **Scheduled Procedure
Step Sequence**. The sequence says *how* and *where* the exam is to be done: the
**modality** (type of device, for example `OP` for ophthalmic photography), the **station
AE title** (which device), and the date and time.

The gateway acts as the imaging device. The phone never talks DICOM.

## How the gateway queries

Code: `src/infrastructure/dicom/WorklistClient.ts` (`buildKeys`) and
`src/application/services/WorklistService.ts`.

On every `GET /worklist` the gateway runs:

```text
findscu -W <mwl.host> <mwl.port> -aec <mwl.called_ae> -aet <mwl.calling_ae> -k <key> -k <key> ... -X -od <temporary folder>
```

- `-W` selects the Modality Worklist information model.
- `-aec` is the **called AE title**, the name of the worklist server (for example
  `FREEDOM_MWL`). `-aet` is the **calling AE title**, the gateway's own name (the setup
  wizard pre-fills `VISILANT`; `config.json` has no default). Many servers accept only calling AE titles that they know, so hospital IT
  must register the gateway's AE title and its IP address.
- `-X -od` writes each response to a file. The gateway converts each file to JSON with
  `dcm2json`, reads it, then deletes the folder. Response content is not retained; diagnostics can retain aggregate counts.

### Keys sent

A key with a value is a **matching key** (a filter). A key without a value is a **return
key** (please send this field back).

| Tag | Name | Sent as | From |
|---|---|---|---|
| (0008,0050) | Accession Number | matching if `?accession_number=` is given, else return | query string |
| (0010,0020) | Patient ID | matching if `?patient_id=` is given, else return | query string |
| (0040,1001) | Requested Procedure ID | matching if set, else return | `mwl.requested_procedure_id` |
| (0010,0010) | Patient's Name | return | |
| (0010,0030) | Patient's Birth Date | return | |
| (0010,0040) | Patient's Sex | return | |
| (0008,0090) | Referring Physician's Name | return | |
| (0020,000D) | Study Instance UID | return | |
| (0032,1060) | Requested Procedure Description | return | |
| (0040,0100) | Scheduled Procedure Step Sequence | sequence, with the keys below | |
| &nbsp;&nbsp;(0008,0060) | Modality | matching if set, else return | `mwl.modality` |
| &nbsp;&nbsp;(0040,0001) | Scheduled Station AE Title | matching if set, else return | `mwl.scheduled_station_ae` |
| &nbsp;&nbsp;(0040,0002) | Scheduled Procedure Step Start Date | matching if `?date=` is given, else return | query string |
| &nbsp;&nbsp;(0040,0003) | Scheduled Procedure Step Start Time | return | |
| &nbsp;&nbsp;(0040,0006) | Scheduled Performing Physician's Name | return | |
| &nbsp;&nbsp;(0040,0007) | Scheduled Procedure Step Description | return | |
| &nbsp;&nbsp;(0040,0009) | Scheduled Procedure Step ID | return | |
| any | The vision tags | return, once each, only when mapped | `mwl.vision` or the saved vision fields; see [Vision fields](#vision-fields) |

There is **no date filter by default**. The worklist is expected to hold only open orders,
and a "today only" filter would hide an order booked yesterday for a patient who is
in the room now.

## The three filters

Without a filter, the worklist server returns **every open order in the hospital**, and
an operator could photograph a patient against the wrong order. Set at least one filter.
The gateway logs a warning at start-up when none is set.

All three are in the `mwl` section of `config.json`, and in **Advanced settings** of the
setup wizard (procedure ID is on the main form). When more than one is set, an order must
match all of them. After setup, administrators can also change these filters in
**Diagnostics → Explain this worklist**; saved dashboard values override the file.

| Setting | DICOM tag | Use it when |
|---|---|---|
| `requested_procedure_id` | Requested Procedure ID (0040,1001) | The HIS uses one **fixed code** for this exam type on every order |
| `modality` | Modality (0008,0060), inside the step | The orders for this device have a **modality that no other device uses** |
| `scheduled_station_ae` | Scheduled Station AE Title (0040,0001), inside the step | The HIS **schedules orders to a named device**. This is the most common and most exact choice |

### How to choose

1. Ask hospital IT how the HIS sends an order to a specific device. Most worklists route
   by **station AE title**: IT sets the scheduled station of the anterior-segment orders to
   the gateway's AE title (for example `VISILANT`). Then set
   `scheduled_station_ae` to that value.
2. Check what Requested Procedure ID means in that HIS. In many systems it is **a different
   number on every order**, like the accession number. Then it cannot be a filter: leave it
   empty.
3. Use `modality` only if the modality is not shared. `OP` (Ophthalmic Photography) is
   also used by **fundus cameras**. At Aravind `OP` means fundus photography, so an `OP`
   filter would show fundus patients on the phone.

### Matching rules

These are DICOM rules. The worklist server applies them, not the gateway.

- A plain value matches exactly: `VISILANT` matches `VISILANT` only.
- `*` matches any number of characters and `?` matches one character. `ASP*` matches
  `ASP01` and `ASP02`.
- A lone `*` is meant to match everything. Some servers apply it only to orders where the
  field has a value, and drop orders where it is empty. To match everything, **remove the
  key** from `mwl` in `config.json` (or leave the field blank in the setup wizard) rather
  than writing `*`. In the JSON file, an empty string is rejected for procedure ID and modality (omit those
  keys instead); an empty `scheduled_station_ae` is accepted and means no filter. The dashboard removes a filter when its field is blank.
- Date matching accepts a single date `20261010`, a range `20261001-20261031`, or an open
  range `20261001-` or `-20261031`.

## Vision fields

The screening report shows visual acuity (VA) and best corrected visual acuity (BCVA) for
each eye. The gateway reads them from the worklist when someone has said which tags carry
them, and adds `va_od`, `va_os`, `bcva_od` and `bcva_os` to the row. OD is the right eye,
OS the left. Without a mapping (the default) rows carry none of these keys, and the report
prints Not available.

Code: `src/domain/vision.ts`, `WorklistService` (`visionReader`), `WorklistClient.buildKeys`.

Two shapes, in `mwl.vision` in `config.json` or as **Vision fields** in the dashboard. Use
one or the other, not both:

```json
"vision": { "va_od": "0011,1001", "va_os": "0011,1002", "bcva_od": "0011,1003", "bcva_os": "0011,1004" }
```

Any subset of the four keys, one tag each. Or one text tag that holds several values, and a
pattern that splits it:

```json
"vision": { "text_tag": "0040,1400", "pattern": "RE (?<va_od>\\S+) LE (?<va_os>\\S+)" }
```

- A tag is written `GGGG,EEEE`, standard or private, at the top level of the response. For
  a tag inside the Scheduled Procedure Step write `0040,0100[0].GGGG,EEEE`; it is read from
  each step, so each row gets the value of its own step. Command, file-meta and item tags
  and the step sequence itself are refused.
- The gateway asks for each mapped tag as a return key. A tag it already asks for (for
  example Requested Procedure Description) is not sent twice. A private tag is requested by
  number only, without its private creator: check with **Inspect incoming records** that the
  server sends it. A value received without a known VR (`UN`) is read as text.
- The pattern is a JavaScript regular expression, matched **case-insensitively** against
  the text (all values of the element, joined with `\`; at most the first 1,024
  characters). Its named groups must be among `va_od`, `va_os`, `bcva_od` and `bcva_os`,
  and at least one is required. A field whose group does not take part in the match is
  missing.

### Normalisation

Each value is trimmed, upper-cased and runs of spaces collapsed. Then:

| Received | Becomes |
|---|---|
| `6/5`, `6/6`, `6/9`, `6/12`, `6/18`, `6/24`, `6/36`, `6/60`, with an optional `P` (partial) | as received, for example `6/12P` |
| `5/60` to `1/60`, with an optional `P` | as received |
| `HM` | `HM` |
| `CF`, `CFCF`, `CF` with a distance (`CF 1M`, `CF @ 2FT`) | `CF` |
| `LP`, `LP+`, `PL`, `PL+`, `PR`, `PR+`, `LP WITH PR` | `PL` |
| `NLP`, `NPL` | `NPL` |
| `FIXING & FOLLOWING`, `F&F`, `-`, `NA`, `N/A`, empty or absent | left out, counted as missing |
| Near vision (`N6`, `N8`…) and anything else | left out, counted as not recognised |

Nothing is guessed: a value not in this table is left out of the row, never approximated.

### What the dashboard shows

A check, preview or support summary counts, over the usable rows, the rows with every mapped
value, the rows with a value missing and the rows with a value not recognised, and the
left-out values by reason (not sent, placeholder, text did not match the pattern, near
vision, not recognised). It never holds a received or normalised value. The values per row
appear only in **Inspect incoming records**: the received tag values with the other
fields, and under each candidate the normalised values and why each other field was left
out.

## What the gateway does with the responses

1. One response can have several scheduled steps. Each step becomes **one row** on the
   phone. A response with no scheduled step still becomes one row, without scheduling
   details.
2. A response without an Accession Number or a Patient ID is **dropped**, because the
   gateway cannot file a photograph without them. The log counts dropped rows but never
   shows their contents.
3. If the response has a Study Instance UID, the gateway **uses it as received** (padding trimmed). Then the
   photographs go into the study that the HIS created. If it is missing, the gateway makes
   one from the accession number and `study_uid_root`, so all photographs for that order
   share a study.
4. Patient's Sex is reduced to `M`, `F` or `O`.
5. Names and dates stay in DICOM form (`FAMILY^GIVEN`, `YYYYMMDD`). The phone formats them.
6. When vision fields are mapped, the normalised VA and BCVA values are added
   ([Vision fields](#vision-fields)). The phone sends them back unchanged in
   `worklist_entry` with each photograph.
7. Orders that already have a completed screening are removed from the list, even if the
   worklist server still returns them. An order with a screening in progress carries its
   delivery status (`submission`).

The row returned to the phone is defined in `src/application/dto/worklist.dto.ts`
(`WorklistEntryDto`).

## Explain an empty worklist in the dashboard

1. Sign in at `/ui`, open **Diagnostics → Explain this worklist**.
2. Refresh **Patients to Screen** on the phone, then select **Refresh results** in the
   dashboard. A “Worklist API request” can come from a phone or another API client;
   it is not proof that a particular phone displayed the response.
3. Read the counts from hospital response files through parsed datasets, candidate
   steps, usable rows, completed rows hidden locally, and rows prepared for the client.
   Missing accession, missing Patient ID and both missing are separate, mutually
   exclusive rejection counts. A failed stage leaves later totals unknown; shown
   counts are partial. Derived Study UIDs are counted separately.
4. If the accession is empty, ask AEH to publish its imaging order ID in `(0008,0050)`.
   Numeric strings and leading zeros are already preserved. The gateway cannot recover
   an API order ID that Freedom MWL never sends.
5. **Run gateway-only check** queries the saved configuration directly. It reads already
   recorded screening completion without reconciling or changing it. It does not contact
   the phone, create captures, release orders or send images to PACS.
6. Administrators can preview a different combination of the three filters without
   saving it. **Save filters** applies them to all connected phones on their next refresh.
   Use values confirmed for anterior imaging: `OP` can also match fundus orders and a
   procedure description is not a procedure ID. **Restore config-file filters** removes the
   saved override and returns to the values loaded from `config.json` at start-up. Only
   one check, preview or inspection runs at a time; a second one returns 409.
   Under **Vision fields**, an administrator enters the VA and BCVA tags (or a text tag and
   pattern), selects **Preview these vision fields** (it uses the filters in the form above
   and shows counts only), then **Save vision fields**. **Restore config-file vision
   fields** returns to `mwl.vision`. A save with both shapes, an incomplete text shape or a
   pattern that does not compile is refused with the reason.
7. For a local support call, an administrator can select **Inspect incoming records**.
   This runs a fresh gateway-only query using the saved filters. The screen shows the
   endpoint and filters used, actual accession and patient identifiers, incoming Study
   UID, procedure fields, scheduled steps and expandable received DICOM JSON. Rejected
   records remain visible. The gateway's effective Study UID is labelled separately as
   received or derived; it does not replace the incoming value in the inspector.

This inspector shows the parsed response before gateway mapping, including fields the
mapper does not use. JSON notation preserves leading zeros and padding; `[""]` is an
empty string, “Empty value” means the element has no values, and “Not sent” means the
tag is absent. Mapping outcomes explain required identifiers, while completed-order
filtering remains an aggregate count above. A later conversion failure leaves earlier
parsed records available and marks mapping unavailable. Invalid JSON cannot be inspected.

Patient values are only in the explicit inspection response and temporary browser view.
They are not saved in the database, recent checks, logs or diagnostic/support archives.
Use **Clear records** when finished; the view also clears after five minutes, on refresh,
navigation and sign-out. Earlier phone requests cannot be reopened as raw records.
The probe does not establish what a phone received or displayed and does not modify
screenings, images or configuration.

The view includes at most 100 records, each at most 64 KiB, with a combined 512 KiB
raw JSON/candidate detail budget and at most 1,000 candidate details. Omitted records
and details are counted visibly; included identifiers are never shortened to fit.
If needed, narrow the saved filters using values confirmed by AEH, then inspect again.

The last 20 finished checks are retained in memory and cleared at restart. Each has a
unique check ID and HTTP request reference; concurrent requests keep separate counters.
Recording is independent of this short history. When enabled, the existing bounded
recorder stores `worklist.explanation` events with counts and filter-presence flags.
Turn recording on before reproducing a problem if the evidence must survive restart.
The regular segment archive shows dropped events and recording limits.

**Download support summary** exports only recent summaries, safe build/runtime metadata,
filter-presence flags, and capability limits. It omits names, patient and order identifiers,
query values, full settings, paths, credentials, raw errors and response datasets. It is a
snapshot of the bounded history, not an end-to-end phone trace or a complete event archive.
The Windows launcher identifies the packaged commit, build time and modified-source flag;
other launches without a recognized build ID show **unverified**.

Phone display remains **not observed** and hospital order completion **not integrated**.
Use **Queue** and **Screenings** for local capture and PACS delivery evidence. PACS
acceptance does not establish completion in AEH's application.

## Test the worklist by hand

Run this in PowerShell on the gateway computer. If `findscu` is not found, first run
`cd "C:\Program Files\Visilant\InSight-Gateway\runtime\dcmtk\bin"` and type `.\findscu`
instead of `findscu`. It asks only for procedure and scheduling fields, so you can see how the orders are coded.
The server may still send patient details: read them on screen only, and do not paste
them into chat, email or tickets.

```powershell
findscu -v -W -aet VISILANT -aec <WORKLIST_AE> <host> <port> `
  -k RequestedProcedureID -k RequestedProcedureDescription `
  -k "ScheduledProcedureStepSequence[0].Modality" `
  -k "ScheduledProcedureStepSequence[0].ScheduledStationAETitle" `
  -k "ScheduledProcedureStepSequence[0].ScheduledProcedureStepDescription" `
  -k "ScheduledProcedureStepSequence[0].ScheduledProcedureStepStartDate"
```

Add `=VALUE` to a key to try a filter, for example
`-k "ScheduledProcedureStepSequence[0].ScheduledStationAETitle=VISILANT"`.

If the association is rejected, the server does not accept the calling AE title or IP
address: hospital IT must register it.

## Changing the worklist query

### Change a filter value at a site

No code change is needed. Change the three filters in **Diagnostics → Explain this
worklist** (no restart), or edit `mwl` in `C:\ProgramData\Visilant\config.json` (or
`config.json` in development) and restart the gateway. If filters were ever saved in the
dashboard, the saved values override the three filter keys in the file at every start:
select **Restore config-file filters** first, then restart. Connection keys (`host`,
`port`, AE titles) always come from the file. Config is checked at start-up: an unknown
or misspelt key stops the gateway with a clear error.

### Add a new filter (for example Requested Procedure Code)

1. **Config.** Add an optional field to `MwlNodeConfig` in `src/config/config.schema.ts`
   with class-validator rules (`@IsOptional() @IsString() @MaxLength(16)`).
2. **Query.** In `WorklistClient.buildKeys`, send the tag as a matching key when the value
   is set. Top-level tags go in `RETURN_KEYS` and the `matching` map. Tags inside the
   Scheduled Procedure Step go through `sps(tag, value)`. Add the tag number to
   `src/infrastructure/dicom/dicom.tags.ts` if it is not there. If the tag is in
   `SPS_RETURN_KEYS`, also exclude it from the return-key loop at the end of `buildKeys`,
   or the key is sent twice.
3. **Wizard (optional).** Add a field in `src/presentation/ui/setup/setup.js`.
4. **Start-up warning.** Include the new key in the "no worklist filter" check in
   `src/index.ts`.
5. **Dashboard.** Add the key to `KEYS` in `WorklistSettingsService.ts`, to
   `WorklistFiltersDto` and the `filters` type in `worklist-diagnostics.dto.ts`, to
   `inspectedQuery` and `report.filters` in `WorklistService.explain`, and to
   `filterLabels` in `src/presentation/ui/app.js`. A saved `worklist.filters.v1` value
   with a different number of keys stops start-up (`restoreAtBoot`), so decide how
   settings already saved at a site are upgraded.
6. **Tests.** Extend `tests/worklist-client.test.ts` to check the exact `-k` arguments.
   Extend `tests/config.test.ts` for validation.
7. **Docs.** Update this page, [configuration.md](configuration.md) and [api.md](api.md).

### Return a new field to the phone

1. Add the tag to `RETURN_KEYS` or `SPS_RETURN_KEYS` in `WorklistClient.ts`.
2. Read it in `WorklistService.toEntry` or `toScheduledStep` and add the field to
   `WorklistEntryDto` or `ScheduledStepDto`.
3. The phone sends the row back unchanged with each photograph, and the gateway rejects
   unknown keys. So a new field must be **optional** in the DTO, and the gateway must be
   updated before any phone that sends it.
4. If the field must go into the DICOM file, see [dicom-output.md](dicom-output.md).
5. Extend `tests/worklist-service.test.ts`.
