// JPEG to DICOM conversion with DCMTK img2dcm. Runs at capture time (CaptureService), so the finished
// .dcm file holds the PHI and SyncWorker only sends it.
import { diagnostics, profile } from '../diagnostics';
import { isAiAssessment, type AiAssessment } from '../../domain/assessment';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Inject, Service } from 'typedi';
import { LOGGER } from '../../tokens';
import type { Logger } from '../logger';
import { readJpegProfile } from '../image/jpeg';
import { DicomClient, ToolMissingError } from './DicomClient';
import { CodedConcept, EXTERNAL_CAMERA, ANTERIOR_SEGMENT_OF_EYE } from './dicom.codes';
import { BIN, LOCAL_TIMEOUT_MS } from './dicom.constants';

// DICOM attributes written into the generated object. CONTAINS PHI — never logged.
// Optional values that are absent are left for img2dcm to write empty (DICOM Type 2)
// rather than invented.
export interface DicomStudyTags {
    patientName?: string;
    patientId?: string;
    patientBirthDate?: string; // DA: YYYYMMDD
    patientSex?: string; // M | F | O
    studyInstanceUid: string;
    seriesInstanceUid: string;
    sopInstanceUid: string;
    accessionNumber?: string;
    studyId?: string;
    studyDate?: string; // DA
    studyTime?: string; // TM
    referringPhysician?: string;
    studyDescription?: string;
    seriesDescription?: string;
    seriesNumber: number;
    instanceNumber: number;
}

export interface DicomImageTags extends DicomStudyTags {
    aiAssessment?: AiAssessment;
    captureLight?: 'WHITE' | 'SLIT' | 'BLUE';
    laterality: 'L' | 'R';
    pupilDilated?: string; // YES | NO
    illumination?: CodedConcept;
    lightPathFilter?: CodedConcept;
}

// A screening report is a PDF document, not an image: the object is built from the same
// patient and study keys, plus the document attributes added by buildEncapsulatedPdf.
export interface DicomReportTags extends DicomStudyTags {
    // The referral level the phone decided (urgent, prompt, ...). It goes into the series
    // description and the document title, so a PACS user can see and sort by it without
    // opening the PDF.
    level?: string;
}

export const REPORT_SERIES_DESCRIPTION = 'AI SCREENING REPORT';
export const REPORT_SERIES_NUMBER = 9;
export const REPORT_DOCUMENT_TITLE = 'Visilant screening report';

// How each referral level reads in the PACS. An unknown level adds nothing.
export const REPORT_LEVEL_LABELS: Readonly<Record<string, string>> = {
    urgent: 'Urgent',
    prompt: 'Prompt',
    non_urgent: 'Non-urgent',
    clinical_correlation: 'Clinical correlation',
    routine: 'Routine',
};

// "AI SCREENING REPORT - PROMPT" and "Visilant screening report - Prompt".
export function reportLabels(level: string | undefined): {
    seriesDescription: string;
    documentTitle: string;
} {
    const label = level ? REPORT_LEVEL_LABELS[level] : undefined;
    return label
        ? {
              seriesDescription: `${REPORT_SERIES_DESCRIPTION} - ${label.toUpperCase()}`,
              documentTitle: `${REPORT_DOCUMENT_TITLE} - ${label}`,
          }
        : { seriesDescription: REPORT_SERIES_DESCRIPTION, documentTitle: REPORT_DOCUMENT_TITLE };
}

// The upload is not a file we can convert (a bad JPEG, or a report that is not a PDF) —
// the caller's fault, not the gateway's. The name predates reports; the behaviour (400) is the same.
export class InvalidImageError extends Error {}

// ImageMagick messages that mean its installation is broken, whatever the input.
const IMAGEMAGICK_INSTALL_FAULT =
    /RegistryKeyLookupFailed|UnableToLoadModule|unable to load module|no (decode|encode) delegate/i;

// Turns a captured JPEG into an Ophthalmic Photography 8 Bit object on disk — the SOP
// class the Aravind PACS expects (1.2.840.10008.5.1.4.1.1.77.1.5.1), Modality OP.
//
// This runs at capture time rather than at send time. The demographics therefore live
// inside the .dcm file and never reach the database, a retry is a plain re-send of a
// finished file, and a tagging problem surfaces while the operator is still at the slit
// lamp instead of silently in a worker an hour later.
@Service()
export class DicomBuilder extends DicomClient {
    constructor(@Inject(LOGGER) logger: Logger) {
        super(logger);
    }

    @profile('dicom.build')
    async build(jpegPath: string, tags: DicomImageTags, outputPath: string): Promise<void> {
        if (
            tags.aiAssessment !== undefined &&
            (tags.captureLight !== 'WHITE' || !isAiAssessment(tags.aiAssessment))
        ) {
            throw new InvalidImageError(
                'AI assessment requires WHITE light and a valid assessment',
            );
        }
        const source = await this.ensureBaseline(jpegPath);
        let privateDirectory: string | undefined;

        try {
            await fs.mkdir(path.dirname(outputPath), { recursive: true });
            // -oph writes the Ophthalmic Photography IOD, including the synchronization,
            // multi-frame and lossy-compression attributes the pilot set by hand.
            const templateArgs: string[] = [];
            if (tags.aiAssessment) {
                privateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'visilant-ai-'));
                const template = path.join(privateDirectory, 'assessment.xml');
                await fs.writeFile(template, assessmentXml(tags.aiAssessment), { mode: 0o600 });
                templateArgs.push('-dx', template);
            }
            await this.run(
                BIN.img2dcm,
                ['-oph', ...templateArgs, source.path, outputPath, ...buildKeyArgs(tags)],
                'img2dcm',
                LOCAL_TIMEOUT_MS,
            );
        } finally {
            if (privateDirectory) await fs.rm(privateDirectory, { recursive: true, force: true });
            if (source.temporary) {
                await fs.rm(path.dirname(source.path), { recursive: true, force: true });
            }
        }
    }

    // Wraps a PDF in an Encapsulated PDF Storage object (SOP class 1.2.840.10008.5.1.4.1.1.104.1,
    // Modality DOC). Current DCMTK deprecates pdf2dcm in favour of dcmencap, and the Windows
    // bundle's DCMTK version decides which one exists, so dcmencap is tried first.
    @profile('dicom.buildPdf')
    async buildEncapsulatedPdf(
        pdfPath: string,
        tags: DicomReportTags,
        outputPath: string,
    ): Promise<void> {
        const head = await readHead(pdfPath, 5);
        if (head.toString('latin1') !== '%PDF-') {
            throw new InvalidImageError('report is not a PDF document');
        }
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        const args = [
            '--title',
            reportLabels(tags.level).documentTitle,
            ...buildReportKeyArgs(tags),
            pdfPath,
            outputPath,
        ];
        if (this.encapsulator !== 'pdf2dcm') {
            try {
                await this.run(BIN.dcmencap, args, 'dcmencap', LOCAL_TIMEOUT_MS);
                return;
            } catch (err) {
                if (!(err instanceof ToolMissingError)) throw err;
                this.logger.warn(
                    'dcmencap not found; falling back to pdf2dcm for report conversion',
                );
                this.encapsulator = 'pdf2dcm';
            }
        }
        // pdf2dcm prints a deprecation warning on stderr; that is not a failure.
        await this.run(BIN.pdf2dcm, args, 'pdf2dcm', LOCAL_TIMEOUT_MS);
    }

    private encapsulator: 'dcmencap' | 'pdf2dcm' = 'dcmencap';

    // img2dcm keeps JPEG pixel data encapsulated rather than decoding it, and only
    // accepts a baseline frame. It also drops EXIF, so a capture the camera stored
    // rotated (an orientation tag rather than rotated pixels) would reach the PACS upside
    // down. We read the header first and re-encode only a non-baseline or rotated
    // capture; an upright baseline JPEG goes to img2dcm untouched.
    @profile('dicom.ensureBaseline')
    private async ensureBaseline(jpegPath: string): Promise<{ path: string; temporary: boolean }> {
        const header = await readHead(jpegPath, 64 * 1024);
        const profile = readJpegProfile(header);
        const rotated = profile.orientation !== 1;
        diagnostics.event('jpeg.profile', {
            baseline: profile.isBaseline,
            status: rotated ? 'rotated' : 'upright',
        });

        if (!profile.isJpeg) {
            throw new InvalidImageError('capture is not a JPEG image');
        }
        if (profile.isBaseline && !rotated) {
            return { path: jpegPath, temporary: false };
        }

        this.logger.info(
            rotated
                ? 'capture carries an EXIF rotation; re-encoding upright before conversion'
                : 'capture is not baseline JPEG; re-encoding before conversion',
        );

        const work = await fs.mkdtemp(path.join(os.tmpdir(), 'visilant-jpeg-'));
        const baseline = path.join(work, 'baseline.jpg');
        try {
            await this.run(
                BIN.magick,
                [
                    jpegPath,
                    '-auto-orient',
                    '-interlace',
                    'none',
                    '-sampling-factor',
                    '2x1',
                    '-strip',
                    '-quality',
                    '92',
                    baseline,
                ],
                'JPEG normalise',
                LOCAL_TIMEOUT_MS,
            );
        } catch (err) {
            await fs.rm(work, { recursive: true, force: true });
            // A missing ImageMagick is this box's fault, not the upload's: rethrow so the
            // capture fails as a server error the app retries, not a 400 it gives up on.
            // Every capture shot with the phone turned round comes through here.
            if (err instanceof ToolMissingError) throw err;
            // The header already said JPEG, so ImageMagick failing to load its own JPEG
            // coder is the same kind of fault: an installer build of ImageMagick copied
            // without its registry keys fails exactly like this on every capture.
            if (err instanceof Error && IMAGEMAGICK_INSTALL_FAULT.test(err.message)) {
                throw new ToolMissingError(
                    `ImageMagick on the gateway cannot convert images (${err.message}). Reinstall the Windows bundle built with the portable ImageMagick.`,
                );
            }
            throw new InvalidImageError('capture could not be read as a JPEG image');
        }
        return { path: baseline, temporary: true };
    }
}

async function readHead(filePath: string, bytes: number): Promise<Buffer> {
    const handle = await fs.open(filePath, 'r');
    try {
        const buffer = Buffer.alloc(bytes);
        const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
        return buffer.subarray(0, bytesRead);
    } finally {
        await handle.close();
    }
}

// Maps tags to img2dcm `-k KEY=VALUE` arguments, skipping anything unset. Exported for
// tests; the argument list is PHI and must never be logged.
function studyPairs(tags: DicomStudyTags): Array<[string, string | undefined]> {
    return [
        ['PatientName', tags.patientName],
        ['PatientID', tags.patientId],
        ['PatientBirthDate', tags.patientBirthDate],
        ['PatientSex', tags.patientSex],
        ['StudyInstanceUID', tags.studyInstanceUid],
        ['SeriesInstanceUID', tags.seriesInstanceUid],
        ['SOPInstanceUID', tags.sopInstanceUid],
        ['AccessionNumber', tags.accessionNumber],
        ['StudyID', tags.studyId],
        ['StudyDate', tags.studyDate],
        ['StudyTime', tags.studyTime],
        ['ReferringPhysicianName', tags.referringPhysician],
        ['StudyDescription', tags.studyDescription],
        ['SeriesDescription', tags.seriesDescription],
        ['SeriesNumber', String(tags.seriesNumber)],
        ['InstanceNumber', String(tags.instanceNumber)],
        ['Manufacturer', 'Visilant'],
    ];
}

function toArgs(pairs: Array<[string, string | undefined]>): string[] {
    const args: string[] = [];
    for (const [key, value] of pairs) {
        if (value !== undefined && value !== '') args.push('-k', `${key}=${value}`);
    }
    return args;
}

// Same patient, study and accession keys as an image, so the report lands in the study
// the images are in. PHI, never logged.
export function buildReportKeyArgs(tags: DicomReportTags): string[] {
    return toArgs([
        ...studyPairs({
            ...tags,
            seriesDescription: reportLabels(tags.level).seriesDescription,
            seriesNumber: REPORT_SERIES_NUMBER,
        }),
        ['Modality', 'DOC'],
        ['BurnedInAnnotation', 'YES'],
    ]);
}

export function buildKeyArgs(tags: DicomImageTags): string[] {
    const pairs: Array<[string, string | undefined]> = [
        ...studyPairs(tags),
        ['Modality', 'OP'],
        ['ImageLaterality', tags.laterality],
        // Row direction anterior, column direction toward the imaged eye's side.
        ['PatientOrientation', `A\\${tags.laterality}`],
        ['PupilDilated', tags.pupilDilated],
    ];

    const args = toArgs(pairs);

    const coded = (sequence: string, concept: CodedConcept | undefined) => {
        if (!concept) return;
        args.push(
            '-k',
            `${sequence}[0].CodeValue=${concept.value}`,
            '-k',
            `${sequence}[0].CodingSchemeDesignator=${concept.scheme}`,
            '-k',
            `${sequence}[0].CodeMeaning=${concept.meaning}`,
        );
    };

    coded('AcquisitionDeviceTypeCodeSequence', EXTERNAL_CAMERA);
    coded('DeviceSequence', EXTERNAL_CAMERA);
    coded('AnatomicRegionSequence', ANTERIOR_SEGMENT_OF_EYE);
    coded('IlluminationTypeCodeSequence', tags.illumination);
    coded('LightPathFilterTypeStackCodeSequence', tags.lightPathFilter);

    return args;
}

// A fresh JPEG conversion has no private blocks. Reserve 0011/10 for this creator.
// Explicit UT in the template preserves the JSON without a site dictionary.
export const AI_PRIVATE_CREATOR = 'VISILANT_AI_1';
export function assessmentXml(assessment: AiAssessment): string {
    const escape = (text: string) =>
        text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');
    return `<?xml version="1.0" encoding="UTF-8"?>
<data-set xfer="1.2.840.10008.1.2.1">
<element tag="0011,0010" vr="LO" vm="1">${AI_PRIVATE_CREATOR}</element>
<element tag="0011,1001" vr="UT" vm="1">${escape(JSON.stringify(assessment))}</element>
</data-set>
`;
}
