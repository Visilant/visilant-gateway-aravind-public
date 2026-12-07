import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
    DicomBuilder,
    DicomInspector,
    DIFFUSE_ILLUMINATION,
    NO_FILTER,
    REPORT_SERIES_NUMBER,
} from '../src/infrastructure/dicom';
import { ReportPdfRenderer } from '../src/infrastructure/report/ReportPdfRenderer';
import { pdfFlatText, readyAssessment, sampleReport } from './report-fixtures';

// The whole report path with the real tools: a white-light photograph built by img2dcm,
// read back, scaled by ImageMagick, rendered to PDF and wrapped by dcmencap or pdf2dcm.
// Opt-in, like the other DCMTK tests: $env:TEST_DCMTK = '1'.
const nativeTest = process.env.TEST_DCMTK === '1' ? test : test.skip;
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

// The gateway writes no Specific Character Set, and dcm2json alone refuses such a file as
// soon as a name has an accent. The report must still be built, with the same bytes for
// the name as the photograph has. (Checked here where the tools take UTF-8 arguments;
// what a Windows code page does to them is not covered by this test.)
nativeTest(
    'reads a photograph with names outside ASCII and files its report under the same name',
    async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'visilant-report-names-'));
        try {
            const builder = new DicomBuilder(logger as never);
            const inspector = new DicomInspector(logger as never);
            const jpeg = path.join(directory, 'eye.jpg'),
                image = path.join(directory, 'eye.dcm');
            execFileSync('magick', [
                '-size',
                '640x480',
                'gradient:#C89F78-#5A3A1E',
                '-interlace',
                'none',
                jpeg,
            ]);
            const names = {
                patientName: 'MÜLLER^ZOË',
                referringPhysician: 'GARCÍA^JOSÉ',
                studyDescription: 'Segmento anterior, cámara',
            };
            await builder.build(
                jpeg,
                {
                    ...names,
                    patientId: 'SYNTHETIC-2',
                    studyInstanceUid: '1.2.826.0.1.3680043.10.1338.999.2',
                    seriesInstanceUid: '1.2.826.0.1.3680043.10.1338.999.2.1',
                    sopInstanceUid: '1.2.826.0.1.3680043.10.1338.999.2.1.1',
                    seriesNumber: 1,
                    instanceNumber: 1,
                    laterality: 'R',
                    captureLight: 'WHITE',
                    illumination: DIFFUSE_ILLUMINATION,
                    lightPathFilter: NO_FILTER,
                    aiAssessment: readyAssessment('mature'),
                },
                image,
            );
            const before = await fs.readFile(image);

            const source = await inspector.readReportSource(image);
            expect(source).toMatchObject({ ...names, patientId: 'SYNTHETIC-2', laterality: 'R' });
            expect(source.assessment?.status).toBe('ready');
            expect((await inspector.readTags(image)).patient_name).toBe('MÜLLER^ZOË');
            expect(await fs.readFile(image)).toEqual(before); // the capture itself is never changed

            const pdfPath = path.join(directory, 'report.pdf'),
                report = path.join(directory, 'report.dcm');
            const result = sampleReport();
            result.patient.name = 'Zoë Müller';
            const { pdf, unprintable } = await new ReportPdfRenderer().render(result, {
                OD: await inspector.extractScaledJpeg(image, 1024),
                OS: await inspector.extractScaledJpeg(image, 1024),
            });
            expect(unprintable).toBe(0);
            await fs.writeFile(pdfPath, pdf);
            await builder.buildEncapsulatedPdf(
                pdfPath,
                {
                    patientName: source.patientName ?? undefined,
                    patientId: source.patientId ?? undefined,
                    studyInstanceUid: source.studyInstanceUid!,
                    seriesInstanceUid: '1.2.826.0.1.3680043.10.1338.999.2.9',
                    sopInstanceUid: '1.2.826.0.1.3680043.10.1338.999.2.9.1',
                    referringPhysician: source.referringPhysician ?? undefined,
                    studyDescription: source.studyDescription ?? undefined,
                    seriesNumber: REPORT_SERIES_NUMBER,
                    instanceNumber: 1,
                },
                report,
            );
            // The same bytes in both objects, so the PACS sees one patient and one study.
            const raw = (file: string, tag: string) =>
                execFileSync('dcmdump', ['-q', '+P', tag, file])
                    .toString('latin1')
                    .replace(/#.*$/gm, '')
                    .trim();
            for (const tag of ['0010,0010', '0008,0090', '0008,1030'])
                expect(raw(report, tag)).toBe(raw(image, tag));
            expect(logger.error).not.toHaveBeenCalled();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    },
    60_000,
);

nativeTest(
    'renders a report from real photographs and wraps it as Encapsulated PDF in their study',
    async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'visilant-report-dicom-'));
        try {
            const builder = new DicomBuilder(logger as never);
            const inspector = new DicomInspector(logger as never);
            const study = {
                patientName: 'SAMPLE^PATIENT',
                patientId: 'SYNTHETIC-1',
                patientBirthDate: '19610315',
                patientSex: 'F',
                studyInstanceUid: '1.2.826.0.1.3680043.10.1338.999.1',
                accessionNumber: 'SYNTH0001',
                studyId: 'SYNTH0001',
                studyDate: '20261201',
                studyTime: '093000',
                referringPhysician: 'SAMPLE^DOCTOR',
                studyDescription: 'Anterior segment imaging',
            };
            const files = {
                OD: path.join(directory, 'od.dcm'),
                OS: path.join(directory, 'os.dcm'),
            };
            for (const [eye, laterality, lens] of [
                ['OD', 'R', 'mature'],
                ['OS', 'L', 'immature'],
            ] as const) {
                const jpeg = path.join(directory, `${eye}.jpg`);
                execFileSync('magick', [
                    '-size',
                    '2000x1500',
                    'gradient:#C89F78-#5A3A1E',
                    '-interlace',
                    'none',
                    '-quality',
                    '90',
                    jpeg,
                ]);
                await builder.build(
                    jpeg,
                    {
                        ...study,
                        seriesInstanceUid: `${study.studyInstanceUid}.${laterality === 'R' ? 1 : 5}`,
                        sopInstanceUid: `${study.studyInstanceUid}.${laterality === 'R' ? 1 : 5}.1`,
                        seriesNumber: laterality === 'R' ? 1 : 5,
                        instanceNumber: 1,
                        laterality,
                        captureLight: 'WHITE',
                        illumination: DIFFUSE_ILLUMINATION,
                        lightPathFilter: NO_FILTER,
                        aiAssessment: readyAssessment(lens),
                    },
                    files[eye],
                );
            }

            const source = await inspector.readReportSource(files.OD);
            expect(source).toMatchObject({
                patientName: 'SAMPLE^PATIENT',
                patientId: 'SYNTHETIC-1',
                patientBirthDate: '19610315',
                patientSex: 'F',
                studyInstanceUid: study.studyInstanceUid,
                accessionNumber: 'SYNTH0001',
                studyId: 'SYNTH0001',
                studyDate: '20261201',
                studyTime: '093000',
                referringPhysician: 'SAMPLE^DOCTOR',
                studyDescription: 'Anterior segment imaging',
                laterality: 'R',
            });
            expect(source.assessment?.status).toBe('ready');
            expect(source.assessment?.lens?.label).toBe('mature');
            expect((await inspector.readReportSource(files.OS)).laterality).toBe('L');

            const photos = {
                OD: await inspector.extractScaledJpeg(files.OD, 1024),
                OS: await inspector.extractScaledJpeg(files.OS, 1024),
            };
            const scaled = path.join(directory, 'scaled.jpg');
            await fs.writeFile(scaled, photos.OD);
            expect(
                execFileSync('magick', ['identify', '-format', '%wx%h %[interlace]', scaled], {
                    encoding: 'utf8',
                }),
            ).toBe('1024x768 None');

            const report = sampleReport();
            const { pdf } = await new ReportPdfRenderer().render(report, photos);
            expect(pdfFlatText(pdf)).toContain(report.referral);
            const pdfPath = path.join(directory, 'report.pdf'),
                dicomPath = path.join(directory, 'report.dcm');
            await fs.writeFile(pdfPath, pdf);
            await builder.buildEncapsulatedPdf(
                pdfPath,
                {
                    patientName: source.patientName ?? undefined,
                    patientId: source.patientId ?? undefined,
                    patientBirthDate: source.patientBirthDate ?? undefined,
                    patientSex: source.patientSex ?? undefined,
                    studyInstanceUid: source.studyInstanceUid!,
                    seriesInstanceUid: `${study.studyInstanceUid}.9`,
                    sopInstanceUid: `${study.studyInstanceUid}.9.1`,
                    accessionNumber: source.accessionNumber ?? undefined,
                    studyId: source.studyId ?? undefined,
                    studyDate: source.studyDate ?? undefined,
                    studyTime: source.studyTime ?? undefined,
                    referringPhysician: source.referringPhysician ?? undefined,
                    studyDescription: source.studyDescription ?? undefined,
                    seriesNumber: REPORT_SERIES_NUMBER,
                    level: report.level,
                    instanceNumber: 1,
                },
                dicomPath,
            );

            const dump = execFileSync('dcmdump', [dicomPath], {
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            });
            const value = (tag: string) =>
                new RegExp(`\\(${tag}\\) \\w\\w (?:\\[([^\\]]*)\\]|=(\\w+))`)
                    .exec(dump)
                    ?.slice(1)
                    .find(Boolean);
            expect(value('0008,0016')).toBe('EncapsulatedPDFStorage'); // 1.2.840.10008.5.1.4.1.1.104.1
            expect(value('0008,0060')).toBe('DOC');
            expect(value('0008,103e')).toBe('AI SCREENING REPORT - PROMPT');
            expect(value('0042,0010')).toBe('Visilant screening report - Prompt');
            expect(value('0042,0012')).toBe('application/pdf');
            expect(value('0028,0301')).toBe('YES');
            expect(value('0020,0011')).toBe('9');
            expect(value('0020,000e')).toBe(`${study.studyInstanceUid}.9`);
            expect(value('0008,0018')).toBe(`${study.studyInstanceUid}.9.1`);
            // Every patient and study key equals the photograph's.
            const imageDump = execFileSync('dcmdump', ['+L', '-M', files.OD], {
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            });
            const imageValue = (tag: string) =>
                new RegExp(`\\(${tag}\\) \\w\\w \\[([^\\]]*)\\]`).exec(imageDump)?.[1];
            for (const tag of [
                '0010,0010',
                '0010,0020',
                '0010,0030',
                '0010,0040',
                '0020,000d',
                '0008,0050',
                '0020,0010',
                '0008,0020',
                '0008,0030',
                '0008,0090',
                '0008,1030',
            ]) {
                expect(value(tag)).toBe(imageValue(tag));
                expect(value(tag)).toBeTruthy();
            }
            expect(logger.error).not.toHaveBeenCalled();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    },
    60_000,
);
