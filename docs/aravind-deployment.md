# Aravind deployment

How the gateway is set up at Aravind, what was learned during installation, and what is
still open. Host addresses are left out of this public document. They are in the
gateway's `config.json` on site and with Aravind IT.

## Status

The gateway ran end to end with Aravind IT in a remote session on 9 October 2026: the
phone read the worklist, and the photographs and the AI result arrived in the PACS. It is
**not in production**. The worklist filter and the go-live list below are still open.

Aravind installs each release the same way: Visilant sends the Windows installer and, for a new
gateway computer, its certificate file; Aravind IT runs it on their own computer, and Visilant
joins by remote session when needed. Steps, including the move from the ZIP bundle used until
December 2026: [aravind-setup.md](aravind-setup.md). Visilant has no computer of its own that can
reach Aravind's worklist or PACS, so every DICOM setting here was confirmed on Aravind's
side, not from a specification.

## How the integration works at Aravind

- **Worklist.** The gateway sends a DICOM C-FIND to a worklist server that Aravind hosts.
  That server reads Aravind's own application API; the gateway never calls that API. The
  connection has no username or password.
- **Matching images to orders.** By **Accession Number** `(0008,0050)`, which is the
  unique order number in Aravind's application and the key their PACS already uses.
- **Procedure status.** The gateway does not send MPPS. The gateway hides an order once
  its screening is complete ([worklist.md](worklist.md)); whether Aravind's worklist server
  also removes it was not confirmed.
- **Images.** Ophthalmic Photography objects, one series per eye and light
  ([dicom-output.md](dicom-output.md)).
- **AI result.** JSON text in the private tag `(0011,1001)` of each white-light image.
  The gateway does not make a PDF.

## Requested by Aravind, not in this repository

- **A PDF report as well as the text result.** Aravind's application needs development to
  show the text, so they asked to receive both. The PDF layout is not yet agreed.
- **Visual acuity from Aravind's application** (VA and BCVA), so staff do not type it on
  the phone. Because the gateway rejects unknown keys, any such field must be added to the
  gateway first, as optional ([CONTRIBUTING.md](../CONTRIBUTING.md#contract-with-the-capture-app)).

## Systems

| Role | System | AE title | Port |
|---|---|---|---|
| Worklist (MWL) | Freedom HIS worklist | `FREEDOM_MWL` | 1090 |
| Image archive (PACS) | dcm4chee-based archive | `DCM4CHEE` | 11112 |
| Gateway (calling AE for both) | Visilant Gateway | `VISILANT` | HTTPS 8443 for the phone (HTTP 8080 before HTTPS is set up) |

Other settings:

| Setting | Value |
|---|---|
| `centre_code` | `ARAVIND` |
| `study_uid_root` | `1.2.826.0.1.3680043.10.1338` (Visilant's UID root) |
| Installed at | `C:\Program Files\Visilant\InSight-Gateway` |
| Data and logs | `C:\ProgramData\Visilant` |

## Worklist filtering: still open

At installation the worklist was **unfiltered**: the procedure ID field held `*`, and the
modality and station filters were empty. The phone therefore shows every open order in
the hospital. This was acceptable for the installation test, but **must be fixed before
real patients**.

What we learned:

- No fixed **Requested Procedure ID** for these orders was available. In many HIS
  systems it is a different number on every order, so it may not be usable as a filter.
- Aravind uses modality **`OP` for fundus photography**. A `modality = OP` filter would
  show fundus patients on the anterior-segment phone, and photographs could be filed
  against a fundus order.

Recommended: Aravind IT schedules the anterior-segment orders for this device to
**Scheduled Station AE Title `VISILANT`**. Then set
`"scheduled_station_ae": "VISILANT"` in `mwl` and **remove** the `requested_procedure_id`
key (an empty string `""` stops the gateway from starting). If filters were saved in the
dashboard, they override these three keys in the file: change them in **Diagnostics →
Explain this worklist** instead, or select **Restore config-file filters** before
restarting. See [worklist.md](worklist.md#the-three-filters).

Use **Diagnostics → Explain this worklist** to check why rows are missing and preview
filter changes before saving them. If an anterior order has an empty Accession Number,
ask AEH to populate `(0008,0050)` with its unique imaging order ID. A saved filter cannot
recover an ID that Freedom never sends. Numeric strings already work.

To inspect actual incoming identifiers and procedure fields locally, sign in as an
administrator and select **Inspect incoming records** on that page. It runs a fresh
query using saved filters and includes rejected rows. The values clear after five
minutes and are excluded from support exports. For a command-line check, run the
`findscu` test in [worklist.md](worklist.md#test-the-worklist-by-hand) with
`-aec FREEDOM_MWL` on the gateway computer.

## ImageMagick fault at installation

The first photograph failed with "capture could not be read as a JPEG image". The bundle
contained an installed (not portable) ImageMagick, which could not find its JPEG module
without registry keys. It was fixed on site by adding the three `MAGICK_*_PATH` lines to
`run.ps1`. The fix, and the test that now catches it, are described in
[troubleshooting.md](troubleshooting.md#capture-could-not-be-read-as-a-jpeg-image).
Current bundles include these lines.

## Before go-live

- [ ] Worklist filter set (station AE recommended) and checked with `findscu`.
- [ ] Aravind IT has registered `VISILANT` with the gateway computer's IP address on both
      `FREEDOM_MWL` and the PACS, including permission to **store**.
- [ ] The gateway computer has a reserved IP address.
- [ ] A test (not real) patient order was photographed, and Aravind confirmed the images in
      the correct study in the PACS viewer, with the right eye and orientation.
- [ ] Aravind decided whether test studies are deleted from the PACS or kept with a test
      label.
- [ ] The PACS keeps the private AI tag `(0011,1001)`, if Aravind wants the AI result
      stored.
- [ ] The computer was restarted and the gateway came back without help.
