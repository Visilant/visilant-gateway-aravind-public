import { DicomImageTags, SLIT_ILLUMINATION, NO_FILTER } from '../src/infrastructure/dicom';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { BIN } from '../src/infrastructure/dicom/dicom.constants';
import {
    buildKeyArgs,
    buildReportKeyArgs,
    DicomBuilder,
    InvalidImageError,
} from '../src/infrastructure/dicom/DicomBuilder';
import { ToolMissingError } from '../src/infrastructure/dicom/DicomClient';
import type { Logger } from '../src/infrastructure/logger';
import { jpegWithOrientation } from './jpeg-fixtures';

const TAGS: DicomImageTags = {
    patientName: 'DEVI^MEENAKSHI',
    patientId: 'MRN100991',
    studyInstanceUid: '1.2.3',
    seriesInstanceUid: '1.2.3.4',
    sopInstanceUid: '1.2.3.4.5',
    accessionNumber: 'ACC001',
    seriesNumber: 3,
    instanceNumber: 2,
    laterality: 'R',
    pupilDilated: 'NO',
    illumination: SLIT_ILLUMINATION,
    lightPathFilter: NO_FILTER,
};

// img2dcm takes "-k KEY=VALUE" pairs; collect them into a map to assert on.
function keys(tags: DicomImageTags): Record<string, string> {
    const args = buildKeyArgs(tags);
    const out: Record<string, string> = {};
    for (let i = 0; i < args.length; i += 2) {
        expect(args[i]).toBe('-k');
        const [key, ...rest] = args[i + 1].split('=');
        out[key] = rest.join('=');
    }
    return out;
}

describe('buildKeyArgs', () => {
    it('writes the Ophthalmic Photography attributes the pilot set', () => {
        const k = keys(TAGS);
        expect(k.Modality).toBe('OP');
        expect(k.ImageLaterality).toBe('R');
        expect(k.PatientOrientation).toBe('A\\R');
        expect(k.PupilDilated).toBe('NO');
        expect(k.SeriesNumber).toBe('3');
        expect(k.InstanceNumber).toBe('2');
        expect(k['AcquisitionDeviceTypeCodeSequence[0].CodeValue']).toBe('R-1021B');
        expect(k['DeviceSequence[0].CodeMeaning']).toBe('External Camera');
        expect(k['AnatomicRegionSequence[0].CodeValue']).toBe('32259006');
        expect(k['AnatomicRegionSequence[0].CodingSchemeDesignator']).toBe('SCT');
        expect(k['AnatomicRegionSequence[0].CodeMeaning']).toBe('Anterior segment of eye');
        expect(k['IlluminationTypeCodeSequence[0].CodeValue']).toBe('R-1020F');
        expect(k['LightPathFilterTypeStackCodeSequence[0].CodeValue']).toBe('111609');
        expect(k['LightPathFilterTypeStackCodeSequence[0].CodingSchemeDesignator']).toBe('DCM');
    });

    // Type 2 attributes with no value are left for img2dcm to write empty. Passing
    // "PatientBirthDate=" would be the same thing; inventing a value would not.
    it('omits unset values instead of inventing them', () => {
        const k = keys({
            ...TAGS,
            patientName: undefined,
            pupilDilated: undefined,
            illumination: undefined,
        });
        expect('PatientName' in k).toBe(false);
        expect('PatientBirthDate' in k).toBe(false);
        expect('PupilDilated' in k).toBe(false);
        expect('IlluminationTypeCodeSequence[0].CodeValue' in k).toBe(false);
    });
});

// DICOM cannot carry an EXIF rotation, so a capture the camera stored turned round must be
// re-encoded upright before img2dcm, or that eye reaches the PACS upside down.
describe('DicomBuilder orientation', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'builder-test-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    async function binariesFor(orientation: number | undefined, fail?: Error): Promise<string[][]> {
        const jpeg = path.join(dir, `capture-${orientation}.jpg`);
        writeFileSync(jpeg, jpegWithOrientation(orientation));
        const logger = {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        } as unknown as Logger;
        const builder = new DicomBuilder(logger);
        const calls: string[][] = [];
        jest.spyOn(
            builder as unknown as { run: (bin: string, args: string[]) => Promise<string> },
            'run',
        ).mockImplementation(async (bin: string, args: string[]) => {
            calls.push([bin, ...args]);
            if (fail && bin === BIN.magick) throw fail;
            return '';
        });
        await builder.build(jpeg, TAGS, path.join(dir, `out-${orientation}.dcm`));
        return calls;
    }

    it('re-encodes a rotated baseline capture upright before img2dcm', async () => {
        const [magick, img2dcm] = await binariesFor(6);
        expect(magick[0]).toBe(BIN.magick);
        expect(magick.indexOf('-auto-orient')).toBeGreaterThan(-1);
        expect(magick.indexOf('-auto-orient')).toBeLessThan(magick.indexOf('-strip'));
        expect(img2dcm[0]).toBe(BIN.img2dcm);
        expect(img2dcm).toContain(magick[magick.length - 1]);
    });

    it.each([1, undefined])(
        'passes an upright baseline capture (orientation %s) straight to img2dcm',
        async orientation => {
            const calls = await binariesFor(orientation);
            expect(calls.map(([bin]) => bin)).toEqual([BIN.img2dcm]);
        },
    );

    it('reports a missing ImageMagick as a gateway fault, not a bad image', async () => {
        await expect(
            binariesFor(6, new ToolMissingError('DICOM JPEG normalise failed: magick not found')),
        ).rejects.toBeInstanceOf(ToolMissingError);
    });

    it.each([
        "magick.exe: RegistryKeyLookupFailed `CoderModulesPath' @ error/module.c/GetMagickModulePath/680.",
        "magick: no decode delegate for this image format `JPEG'",
    ])('reports a broken ImageMagick install as a gateway fault: %s', async stderr => {
        const result = binariesFor(6, new Error(`DICOM JPEG normalise failed: ${stderr}`));
        await expect(result).rejects.toBeInstanceOf(ToolMissingError);
        await expect(result).rejects.toThrow(/ImageMagick on the gateway/);
    });

    it('still rejects an image ImageMagick cannot read', async () => {
        await expect(
            binariesFor(6, new Error('DICOM JPEG normalise failed: improper image header')),
        ).rejects.toBeInstanceOf(InvalidImageError);
    });
});

describe('buildReportKeyArgs', () => {
    const {
        laterality: _l,
        pupilDilated: _p,
        illumination: _i,
        lightPathFilter: _f,
        ...study
    } = TAGS;
    const pairs = (extra: { level?: string } = {}): Record<string, string> => {
        const args = buildReportKeyArgs({
            ...study,
            ...extra,
            patientBirthDate: '19610315',
            patientSex: 'F',
            studyId: 'ACC001',
            studyDate: '20261201',
            studyTime: '093000',
            referringPhysician: 'SAMPLE^DOCTOR',
            studyDescription: 'Anterior segment imaging',
            seriesDescription: 'ignored',
            seriesNumber: 1,
        });
        const out: Record<string, string> = {};
        for (let i = 0; i < args.length; i += 2) {
            expect(args[i]).toBe('-k');
            const [key, ...rest] = args[i + 1].split('=');
            out[key] = rest.join('=');
        }
        return out;
    };

    it('writes a DOC series with the fixed report attributes', () => {
        const k = pairs();
        expect(k.Modality).toBe('DOC');
        expect(k.SeriesDescription).toBe('AI SCREENING REPORT');
        expect(k.SeriesNumber).toBe('9');
        expect(k.BurnedInAnnotation).toBe('YES');
        expect(k.Manufacturer).toBe('Visilant');
    });

    it('puts the referral level in the series description', () => {
        expect(pairs({ level: 'prompt' }).SeriesDescription).toBe('AI SCREENING REPORT - PROMPT');
    });

    it('keeps the plain labels for a level it does not know', () => {
        expect(pairs({ level: 'something_new' }).SeriesDescription).toBe('AI SCREENING REPORT');
    });

    it('carries the same patient and study keys as an image', () => {
        expect(pairs()).toMatchObject({
            PatientName: 'DEVI^MEENAKSHI',
            PatientID: 'MRN100991',
            PatientBirthDate: '19610315',
            PatientSex: 'F',
            StudyInstanceUID: '1.2.3',
            SeriesInstanceUID: '1.2.3.4',
            SOPInstanceUID: '1.2.3.4.5',
            AccessionNumber: 'ACC001',
            StudyID: 'ACC001',
            StudyDate: '20261201',
            StudyTime: '093000',
            ReferringPhysicianName: 'SAMPLE^DOCTOR',
            StudyDescription: 'Anterior segment imaging',
            InstanceNumber: '2',
        });
    });

    it('carries no image-only attributes', () => {
        const k = pairs();
        for (const key of ['ImageLaterality', 'PatientOrientation', 'PupilDilated'])
            expect(key in k).toBe(false);
        expect(Object.keys(k).some(key => key.includes('CodeSequence'))).toBe(false);
    });

    it('omits unset values instead of inventing them', () => {
        const args = buildReportKeyArgs({
            studyInstanceUid: '1.2.3',
            seriesInstanceUid: '1.2.3.4',
            sopInstanceUid: '1.2.3.4.5',
            seriesNumber: 9,
            instanceNumber: 1,
        });
        expect(
            args.some(arg =>
                /^(PatientName|PatientBirthDate|AccessionNumber|StudyDate)=/.test(arg),
            ),
        ).toBe(false);
    });
});

describe('DicomBuilder.buildEncapsulatedPdf', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'builder-pdf-test-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const {
        laterality: _l,
        pupilDilated: _p,
        illumination: _i,
        lightPathFilter: _f,
        ...study
    } = TAGS;
    let serial = 0;

    function setup(content: string, failFor: string[] = []) {
        const pdf = path.join(dir, `report-${++serial}.pdf`);
        writeFileSync(pdf, content);
        const logger = {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        } as unknown as Logger;
        const builder = new DicomBuilder(logger);
        const calls: string[][] = [];
        jest.spyOn(
            builder as unknown as { run: (bin: string, args: string[]) => Promise<string> },
            'run',
        ).mockImplementation(async (bin: string, args: string[]) => {
            calls.push([bin, ...args]);
            if (failFor.includes(bin)) throw new ToolMissingError('not found');
            return '';
        });
        return { pdf, builder, calls, logger };
    }

    it('rejects a file that is not a PDF before running any tool', async () => {
        const { pdf, builder, calls } = setup('<html>not a pdf</html>');
        await expect(
            builder.buildEncapsulatedPdf(pdf, study, path.join(dir, 'o.dcm')),
        ).rejects.toBeInstanceOf(InvalidImageError);
        expect(calls).toEqual([]);
    });

    it('puts the referral level in the document title', async () => {
        const { pdf, builder, calls } = setup('%PDF-1.4\n');
        const out = path.join(dir, 'o.dcm');
        await builder.buildEncapsulatedPdf(pdf, { ...study, level: 'non_urgent' }, out);
        expect(calls[0].slice(1, 3)).toEqual(['--title', 'Visilant screening report - Non-urgent']);
        expect(calls[0]).toContain('SeriesDescription=AI SCREENING REPORT - NON-URGENT');
    });

    it('runs dcmencap with the document title and the report keys', async () => {
        const { pdf, builder, calls } = setup('%PDF-1.4\n');
        const out = path.join(dir, 'o.dcm');
        await builder.buildEncapsulatedPdf(pdf, study, out);
        expect(calls).toHaveLength(1);
        expect(calls[0].slice(0, 3)).toEqual([
            BIN.dcmencap,
            '--title',
            'Visilant screening report',
        ]);
        expect(calls[0].slice(-2)).toEqual([pdf, out]);
        expect(calls[0]).toEqual(
            expect.arrayContaining([
                'Modality=DOC',
                'SeriesDescription=AI SCREENING REPORT',
                'BurnedInAnnotation=YES',
                'PatientID=MRN100991',
                'StudyInstanceUID=1.2.3',
            ]),
        );
    });

    it('falls back to pdf2dcm when dcmencap is missing, and remembers it', async () => {
        const { pdf, builder, calls, logger } = setup('%PDF-1.4\n', [BIN.dcmencap]);
        await builder.buildEncapsulatedPdf(pdf, study, path.join(dir, 'o.dcm'));
        await builder.buildEncapsulatedPdf(pdf, study, path.join(dir, 'o2.dcm'));
        expect(calls.map(call => call[0])).toEqual([BIN.dcmencap, BIN.pdf2dcm, BIN.pdf2dcm]);
        expect(calls[1].slice(1)).toEqual(calls[0].slice(1));
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('reports a gateway fault when neither tool is installed', async () => {
        const { pdf, builder } = setup('%PDF-1.4\n', [BIN.dcmencap, BIN.pdf2dcm]);
        await expect(
            builder.buildEncapsulatedPdf(pdf, study, path.join(dir, 'o.dcm')),
        ).rejects.toBeInstanceOf(ToolMissingError);
    });

    it('does not fall back on a failure other than a missing tool', async () => {
        const { pdf, builder } = setup('%PDF-1.4\n');
        const run = (builder as unknown as { run: jest.Mock }).run.mockRejectedValue(
            new Error('bad'),
        );
        await expect(
            builder.buildEncapsulatedPdf(pdf, study, path.join(dir, 'o.dcm')),
        ).rejects.toThrow('bad');
        expect(run).toHaveBeenCalledTimes(1);
        expect(run.mock.calls[0][0]).toBe(BIN.dcmencap);
    });
});
