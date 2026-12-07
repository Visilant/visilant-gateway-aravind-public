# Screening report

The phone runs the three classifiers on each eye and turns the two results into a
referral with a rule-based decision tree. It shows that referral to the operator. This
page describes how the same result becomes a PDF in the PACS.

- **The phone decides.** It computes the report result and shows it. It works without the
  gateway.
- **The gateway prints.** The phone sends the result to the gateway. The gateway renders
  one A4 page from exactly those strings and the two white-light photographs it already
  holds, wraps the PDF as a DICOM Encapsulated PDF object in the same study, and sends it
  to the PACS.
- **The gateway never runs the decision rules.** A gateway with a different rule version
  could otherwise file a PDF that disagrees with what the operator was shown.

Code: `src/application/dto/report.dto.ts` (the contract),
`src/application/services/ReportService.ts` (the flow),
`src/infrastructure/report/ReportPdfRenderer.ts` (the page),
`src/infrastructure/dicom/DicomBuilder.ts` (`buildEncapsulatedPdf`).
A rendered sample from made-up data is in
[samples/screening-report-sample.pdf](samples/screening-report-sample.pdf); make it again
with `npx ts-node dev/report-sample.ts`.

## For the phone, in short

1. Read `GET /screenings/capabilities`. Send a report only when it has `"report": 1`. A
   gateway without it answers `PUT /screenings/:id/report` with 404.
2. Register the screening (`POST /screenings`) as today.
3. Send the result: `PUT /screenings/<screening id>/report`. Do this **right after
   registration, before the captures**. The gateway then keeps the two photographs the
   report needs until the PDF is built, whatever its `retention` setting. A report sent
   after the captures also works, as long as the photographs are still on the gateway.
4. Upload the captures as today. The gateway builds the PDF when the last declared
   capture has been accepted.
5. Store the result when the operator submits and send the **same result** on every
   retry. The gateway keeps the first one it accepted.

The report never changes what happens to the photographs. Sending it, not sending it,
or having it refused has no effect on capture uploads or on the screening's state.

## `PUT /screenings/:id/report`

Signed-in user, JSON body, at most 1 MB. `:id` is the registered screening ID.

| Answer | Meaning | What the phone does |
|---|---|---|
| 200 `{ "data": <report status> }` | The result is stored. The answer comes as soon as it is stored, before any PDF is built, so `state` is normally `WAITING`; read the screening's `report` later for what became of it (below) | Done. Do not send again |
| 400 | The body is not a valid report (`details` names the fields, never their values) | A fault in the app. Do not retry the same body |
| 401 | Not signed in | Sign in, send again |
| 404 | No screening with this ID. Register it first. An older gateway also answers 404 | Register, or stop if the capability is absent |
| 409 | The screening was released, or a **different** result is already stored for it | Done. Do not send again |
| 5xx, no answer | The gateway could not store it | Retry later with the same body |

The answer never waits for a PDF build, this screening's or another's: the phone sends the
photographs after it. The build starts in the background, and a rejection or a failed build
shows later in the screening's `report` status.

Repeating the same result returns 200 with the current status and changes nothing. Two
results are the same when everything except the `patient` block is equal.

## The report result

Unknown keys are rejected at every level. Every text field is one line: no line breaks,
no control characters, no leading or trailing space, at most the given length. The
gateway prints the text as it arrives.

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | `1` | Version of this contract |
| `config_version` | integer ≥ 1 | `version` of the phone's `report-config.json`: the wording and rules that produced the result |
| `generated_at` | UTC time, `YYYY-MM-DDTHH:MM:SS.sssZ` | When the phone computed the result. Becomes the PDF's creation date |
| `patient.id` | text ≤ 64 | Patient ID as shown. Must equal the Patient ID of the photographs |
| `patient.name` | text ≤ 128 | Patient name as shown, for example `SAMPLE PATIENT` |
| `patient.age` | text ≤ 32 | Age as shown, for example `65` or `Not available` |
| `patient.exam_date` | text ≤ 32 | Date of exam as shown, for example `1 Dec 2026` |
| `eyes.OD`, `eyes.OS` | object | Right eye and left eye. Both are required |
| `eyes.<eye>.capture_id` | capture ID | The declared capture ID (`Idempotency-Key`) of that eye's white-light photograph, the one the AI result came from. The two eyes name different captures |
| `eyes.<eye>.va`, `.bcva` | text ≤ 32 | Visual acuity as shown, for example `6/24` or `Not available` |
| `eyes.<eye>.quality` | text ≤ 48 | Image quality as shown, for example `Acceptable image` |
| `eyes.<eye>.findings` | array of 3 | One per classifier: `pterygium`, `cornea` and `lens`, each exactly once. Both eyes list them in the same order with the same headings. The order is the order of the rows on the page |
| `findings[].module` | `pterygium`, `cornea` or `lens` | The classifier |
| `findings[].heading` | text ≤ 32 | The row heading, for example `Lens` |
| `findings[].label` | identifier | The classifier's label, for example `mature`. Must equal the label in the AI result uploaded with the photograph |
| `findings[].text` | text ≤ 64 | The wording shown, for example `Mature cataract` |
| `findings[].confidence_text` | `98` or `97.6` | The confidence as shown, without the percent sign. The gateway adds `%` |
| `findings[].flagged` | boolean | `true` prints the wording in bold red |
| `primary_eye` | `OD` or `OS` | The eye that produced the referral |
| `level` | identifier | Referral level, for example `prompt` |
| `rule_id` | identifier | The rule that matched, for example `cataract` |
| `referral` | text ≤ 200 | The referral line |
| `explanation` | text ≤ 1000 | The explanation |
| `disclaimer` | text ≤ 600 | The footer text |

An identifier is 1 to 32 characters: a lower-case letter, then lower-case letters,
digits or `_`. `level`, `rule_id` and `label` are not printed; `level`, `rule_id`,
`primary_eye` and the two versions are kept in the database.

The gateway does not want what it already has: no photographs, no probabilities, no
study or order keys. It takes those from the captures.

### Full example

```json
{
  "schema_version": 1,
  "config_version": 1,
  "generated_at": "2026-12-01T09:31:07.000Z",
  "patient": {
    "id": "SYNTHETIC-1",
    "name": "SAMPLE PATIENT",
    "age": "65",
    "exam_date": "1 Dec 2026"
  },
  "eyes": {
    "OD": {
      "capture_id": "capture-od-white",
      "va": "Hand movements",
      "bcva": "Hand movements",
      "quality": "Acceptable image",
      "findings": [
        { "module": "pterygium", "heading": "Pterygium", "label": "negative", "text": "Normal", "confidence_text": "98", "flagged": false },
        { "module": "cornea", "heading": "Cornea", "label": "normal", "text": "Clear", "confidence_text": "95", "flagged": false },
        { "module": "lens", "heading": "Lens", "label": "mature", "text": "Mature cataract", "confidence_text": "98", "flagged": true }
      ]
    },
    "OS": {
      "capture_id": "capture-os-white",
      "va": "6/24",
      "bcva": "6/9P",
      "quality": "Acceptable image",
      "findings": [
        { "module": "pterygium", "heading": "Pterygium", "label": "negative", "text": "Normal", "confidence_text": "96", "flagged": false },
        { "module": "cornea", "heading": "Cornea", "label": "normal", "text": "Clear", "confidence_text": "91", "flagged": false },
        { "module": "lens", "heading": "Lens", "label": "immature", "text": "Immature cataract", "confidence_text": "89", "flagged": true }
      ]
    }
  },
  "primary_eye": "OD",
  "level": "prompt",
  "rule_id": "cataract",
  "referral": "Prompt referral within 4 weeks for cataract surgery evaluation",
  "explanation": "The model prediction of likely mature cataract in the right eye is consistent with the markedly reduced vision (hand movements). AAO guidelines note that visually significant cataracts are typically referred for surgical evaluation when BCVA ≤6/12.",
  "disclaimer": "This AI-assisted screening is a clinical decision support tool and must not be used as a final diagnosis. All results require validation by a licensed ophthalmologist through a comprehensive clinical examination and appropriate ancillary testing."
}
```

`tests/report-dto.test.ts` checks that this example is valid and is the one the tests
use. From the phone's `ReportModel`: `patient.examDate` becomes `patient.exam_date`,
`primaryEye` `primary_eye`, `ruleId` `rule_id`, and `confidenceText`
`confidence_text`; `capture_id`, `config_version` and `generated_at` are added; `status`,
`confidence`, `uncertain`, `anyUncertain`, `rule` and `ruleIndex` are left out.

## Report status

The answer to the PUT, and the `report` field of every screening status
(`GET /screenings/:id`, `GET /screenings`, the worklist `submission`). `report` is `null`
when no result was sent.

```json
{
  "state": "PENDING",
  "reason": null,
  "schema_version": 1,
  "config_version": 1,
  "level": "prompt",
  "rule_id": "cataract",
  "primary_eye": "OD",
  "received_at": "2026-12-01T09:31:09.412Z",
  "filed_at": "2026-12-01T09:31:15.020Z",
  "gateway_capture_id": "0b0e3a52-7d0f-4b4a-9c53-1f0a3b0f6c11"
}
```

| `state` | Meaning | Final? |
|---|---|---|
| `WAITING` | The result is stored. The PDF is built when every declared capture has been accepted | No |
| `PENDING` | The PDF is built and queued for the PACS | No |
| `SENDING` | Being sent | No |
| `SENT` | The PACS confirmed it | Yes |
| `STORED` | The PDF is built and kept on the gateway; `report.send_to_pacs` is off | Yes |
| `FAILED` | `reason` `delivery_failed`: the PACS did not take it after `max_send_attempts`. An operator can press **Retry** on its row under **Queue**. `reason` `render_failed`: the gateway could not build it in twelve attempts over about eight hours, or the result does not fit on one page even at the smallest text size, and gave up | `delivery_failed` until retried; `render_failed` yes |
| `REJECTED` | The result does not match the captures the gateway holds. `reason` says how | Yes |
| `CANCELLED` | The screening was released before the PDF was built | Yes |

`filed_at` is when the PDF was built. `gateway_capture_id` is the queue row of the
report object (`GET /captures/:id`), `null` until it is queued and when it is not sent.

### Reject reasons

Before it builds the PDF, the gateway checks the result against what it holds itself.

| `reason` | The check that failed |
|---|---|
| `capture_not_declared` | An eye's `capture_id` is not a capture of this screening |
| `capture_file_missing` | That photograph is no longer on the gateway (it was sent and removed before the result arrived) |
| `wrong_eye` | The photograph's Image Laterality is not that eye (`OD` is `R`, `OS` is `L`) |
| `assessment_not_ready` | The photograph has no AI result with status `ready`. An AI result is stored only with a white-light photograph, so this also covers a photograph under another light |
| `findings_mismatch` | A finding's `label` differs from the label in that photograph's AI result |
| `patient_mismatch` | `patient.id` differs from the Patient ID in the photograph |

A rejected report is final for its screening. The wording, the confidence text, the
referral and the explanation are not checked: they come from the phone's report
configuration, which the gateway does not have.

## A screening's COMPLETED state does not wait for the report

`COMPLETED` means that every **declared capture** is confirmed in the PACS. The report is
not a declared capture and is never part of that rule.

- A PACS that refuses Encapsulated PDF would otherwise keep every screening open for
  ever: its order would stay on the worklist and the phone would never see its images
  as delivered. A report failure must never block the images.
- The gateway cannot know that a report is coming. Older phones send none, and a phone
  may send one late or never. Waiting for it would need a timeout that is wrong for
  somebody.
- The report has its own state, in the same status object. A phone or the operator page
  that wants to know whether the PDF arrived reads `report.state`.

The report's queue row is not attached to the screening, so it also cannot make a
screening `NEEDS_ATTENTION` and cannot stop the inactivity release. A report that the
PACS refuses does count as a failed capture in `/health`, so that somebody looks.

## The page

One A4 page with the layout of the sample report:

1. The logo and the word Visilant.
2. **Patient Info**: patient ID, name, age, date of exam.
3. **Eye Examination**, one column per eye: VA, BCVA, the white-light photograph, image
   quality score.
4. **AI-Supported Analysis**: one row per finding with its wording and confidence for each
   eye, then the referral and the explanation.
5. The disclaimer.

The photographs come from the captures named by `capture_id`. Each is scaled so that its
long edge is at most 1024 pixels (`magick -resize 1024x1024>`, quality 82), never
enlarged. The photograph row takes the space the text leaves. When the text still does not
fit, the report text is printed smaller, in steps down to 60 % of its size, so a result at
the longest allowed lengths stays on one page. A result that does not fit even then is
`FAILED` (`render_failed`) at once: the same strings never fit later.

The PDF is made with **pdfkit**, in JavaScript, with no browser. The font is Arimo
(the metrics of Arial), embedded, from the `@expo-google-fonts/arimo` package. A
character that the font does not have (for example a name in Tamil script) prints as
`�`, and the gateway logs how many there were, never the text. Latin letters with
accents print as they are.

The same result and the same two scaled photographs always give the same bytes: the
document dates are `generated_at`, the file is written uncompressed, and nothing random
or time-dependent goes in. Keep pdfkit on 0.20.x: its later versions need
`require()` of ES modules, which the Node 22 of a Windows bundle may not have.

## The DICOM object

See [dicom-output.md](dicom-output.md#screening-report-encapsulated-pdf). In short:
Encapsulated PDF Storage, Modality `DOC`, in the study of the photographs with their
patient and study keys, sent by the same queue. The referral level is in the labels a PACS
list shows, so a reader can sort or filter by it without opening the PDF: Series
Description `AI SCREENING REPORT - PROMPT` and Document Title
`Visilant screening report - Prompt` (Urgent, Prompt, Non-urgent, Clinical correlation or
Routine).

## No PDF in the PACS until vision is mapped

A report is also `STORED` while no vision field is mapped.

The rules that read VA and BCVA never fire without them, and a Routine report in the PACS
would then read as a full assessment. So while no vision field is mapped in the worklist
settings (`mwl.vision`, [worklist.md](worklist.md#vision-fields)), a report is built and
kept on the gateway as `STORED`, and nothing is sent. The phone still shows its Report card.
Once a field is mapped, new reports go to the PACS; reports already stored stay stored.

## Files and patient data

All under `storage_root/<accession>/`, named from the screening ID:

| File | Holds | Removed |
|---|---|---|
| `<screening id>.report.json` | The result as sent, with the patient's name | As soon as the report leaves `WAITING`. One left by a power cut at that moment is removed at the next start |
| `<screening id>.report.pdf` | The rendered page | With the DICOM file, by `retention`. When the report is kept on the gateway (`STORED`), the newest `retention_keep_count` PDFs stay and older ones are removed |
| `<screening id>.report.dcm` | The Encapsulated PDF object | By `retention`, like a photograph: after the PACS confirms it |

The `screening_report` table holds no patient data: states, versions, `level`,
`rule_id`, the two capture IDs, and a SHA-256 of the result **without its `patient`
block**. The log has screening IDs, states and reasons only.

While a report is `WAITING`, the two photographs it names are not removed after
delivery, under `DELETE_ON_SENT` and under `KEEP`. When the report is built, rejected,
failed or cancelled, `retention` applies to them again at once.

A PDF kept on the gateway (`STORED`) has no copy in the PACS. The gateway keeps the newest
`retention_keep_count` of them (about 0.1 to 0.5 MB each), the same number as sent
photographs under `KEEP`, and removes older ones at start-up and every five minutes. The
report's row stays; `GET /screenings/:id/report/pdf` then answers 404.

## When things go wrong

| What happens | What the gateway does |
|---|---|
| Power cut after a report leaves `WAITING` and before its result file is removed | The first sweep after start-up removes the result file of every report that is not `WAITING` |
| Power cut after the result is stored | At start-up and every five minutes, every `WAITING` report is looked at again and built if its captures are all there |
| Power cut while the PDF is being built | The files have fixed names, so the next attempt overwrites them. One report object per screening, always with the same SOP Instance UID |
| The stored result file is lost or damaged | The build fails with "the phone must send the report again". The phone's retry of the same result writes the file again |
| A tool is missing or fails (ImageMagick, `dcmencap`), or the disk is full | The attempt is counted and logged, and tried again after a wait that doubles from five minutes to an hour. A restart tries at once. After twelve attempts, about eight hours, the report is `FAILED` (`render_failed`) and its files are removed. The phone no longer has the result by then, so that report is lost |
| The PACS refuses the object | The queue retries with back-off, then parks the row as `FAILED`. The screening is not affected. For a PACS that never accepts this SOP class, set `report.send_to_pacs` to `false` and restart |
| `report.send_to_pacs` is turned off while reports are queued or `FAILED` | At the next start, and every five minutes, each report that has not reached the PACS is taken out of the queue: its capture row stays, with status `WITHDRAWN`, and is never sent. Its PDF stays, its state becomes `STORED`, and it no longer counts in `/health`. A report that was sent stays `SENT` |
| The screening is released or expires | A `WAITING` report becomes `CANCELLED` and its stored result is removed. A report already queued goes to the PACS |

## `GET /screenings/:id/report/pdf`

The rendered PDF (`application/pdf`, `Cache-Control: no-store`), for the operator page.
404 when the screening has no built report or the file was removed by `retention`.

## Configuration

| Key | Default | Purpose |
|---|---|---|
| `report.send_to_pacs` | `true` | `false`: the PDF is rendered and kept on the gateway, not wrapped and not sent. The report's state is `STORED`. Reports still queued or `FAILED` when it is turned off become `STORED` too. Turning it on later does not send the reports already stored. Kept PDFs follow `retention_keep_count` |

## Changing the contract

The phone app is not in this repository. A new optional field goes into
`report.dto.ts` and this page first, and is installed on gateways before a phone sends
it. A change that an installed gateway would reject, or that changes what an existing
field means, needs a new `schema_version` and a new capability value, so that a phone
can tell which gateway it is talking to.
