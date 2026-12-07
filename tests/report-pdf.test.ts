import { readFileSync } from 'fs';
import path from 'path';
import {
    ReportDoesNotFitError,
    ReportPdfRenderer,
    REPORT_TITLE,
} from '../src/infrastructure/report/ReportPdfRenderer';
import { LOGO_GLYPH_PATH, LOGO_TILE } from '../src/infrastructure/report/logo';
import { OD_JPEG, OS_JPEG, pdfFlatText, pdfText, sampleReport } from './report-fixtures';

const renderer = new ReportPdfRenderer();
const photos = { OD: OD_JPEG, OS: OS_JPEG };
const count = (pdf: Buffer, needle: string) => pdf.toString('latin1').split(needle).length - 1;

describe('ReportPdfRenderer', () => {
    it('prints every section and string of the report result', async () => {
        const report = sampleReport();
        const { pdf, unprintable } = await renderer.render(report, photos);
        const lines = pdfText(pdf).split('\n');
        const flat = pdfFlatText(pdf);

        expect(unprintable).toBe(0);
        // The sections of the sample report, in page order.
        const order = [
            'Visilant',
            'Patient Info:',
            'Eye Examination:',
            'VA:',
            'BCVA:',
            'Image:',
            'Image quality score:',
            'AI-Supported Analysis:',
            'Pterygium:',
            'Cornea:',
            'Lens:',
            'Referral:',
            'Explanation:',
        ];
        const positions = order.map(text => lines.indexOf(text));
        expect(positions.every(position => position >= 0)).toBe(true);
        // Explanation's label is centred on a three-line cell, so only the rest is in order.
        expect(positions.slice(0, -1)).toEqual([...positions.slice(0, -1)].sort((a, b) => a - b));

        for (const text of [
            'Patient ID:',
            report.patient.id,
            'Patient name:',
            report.patient.name,
            'Patient age:',
            report.patient.age,
            'Date of exam:',
            report.patient.exam_date,
            'OD',
            'OS',
            'Confidence',
            report.referral,
        ]) {
            expect(lines).toContain(text);
        }
        for (const eye of ['OD', 'OS'] as const) {
            expect(lines).toContain(report.eyes[eye].va);
            expect(lines).toContain(report.eyes[eye].bcva);
            expect(lines).toContain(report.eyes[eye].quality);
            for (const finding of report.eyes[eye].findings) {
                expect(lines).toContain(finding.text);
                expect(lines).toContain(`${finding.confidence_text}%`);
            }
        }
        // Wrapped over several lines, the "≤" included.
        expect(flat).toContain(report.explanation);
        expect(flat).toContain(report.disclaimer);
    });

    it('embeds both photographs as they are', async () => {
        const { pdf } = await renderer.render(sampleReport(), photos);
        expect(count(pdf, '/Subtype /Image')).toBe(2);
        expect(count(pdf, '/Filter /DCTDecode')).toBe(2);
        expect(pdf.includes(OD_JPEG)).toBe(true);
        expect(pdf.includes(OS_JPEG)).toBe(true);
        // OD is the left column: its photograph is placed first.
        expect(pdf.indexOf(OD_JPEG)).toBeLessThan(pdf.indexOf(OS_JPEG));
    });

    it('is one A4 page with the fonts embedded', async () => {
        const { pdf } = await renderer.render(sampleReport(), photos);
        const source = pdf.toString('latin1');
        expect(source.startsWith('%PDF-1.4')).toBe(true);
        expect(source.trimEnd().endsWith('%%EOF')).toBe(true);
        expect(source.match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
        expect(source).toContain('/MediaBox [0 0 595.28 841.89]');
        expect(source).toMatch(/\/BaseFont \/[A-Z]{6}\+Arimo-Regular/);
        expect(source).toMatch(/\/BaseFont \/[A-Z]{6}\+Arimo-Bold/);
        expect(count(pdf, '/FontFile2')).toBe(2);
        // No font left for the viewer to substitute.
        expect(source).not.toMatch(/Helvetica|\/Type1\b/);
    });

    it('gives the same bytes for the same input', async () => {
        const first = await renderer.render(sampleReport(), photos);
        await new Promise(resolve => setTimeout(resolve, 1100)); // a clock in the output would show here
        const second = await new ReportPdfRenderer().render(sampleReport(), {
            OD: Buffer.from(OD_JPEG),
            OS: Buffer.from(OS_JPEG),
        });
        expect(second.pdf.equals(first.pdf)).toBe(true);
    });

    it('gives different bytes when the result or a photograph differs', async () => {
        const base = (await renderer.render(sampleReport(), photos)).pdf;
        const otherReferral = {
            ...sampleReport(),
            referral: 'Routine follow-up; no referral needed',
        };
        expect((await renderer.render(otherReferral, photos)).pdf.equals(base)).toBe(false);
        expect(
            (await renderer.render(sampleReport(), { OD: OS_JPEG, OS: OD_JPEG })).pdf.equals(base),
        ).toBe(false);
    });

    it('dates the document from generated_at, not from the clock', async () => {
        const { pdf } = await renderer.render(sampleReport(), photos);
        const source = pdf.toString('latin1');
        expect(source.match(/\(D:\d{14}Z\)/g)).toEqual([
            '(D:20261201093107Z)',
            '(D:20261201093107Z)',
        ]);
        const later = { ...sampleReport(), generated_at: '2027-01-02T03:04:05.000Z' };
        expect((await renderer.render(later, photos)).pdf.toString('latin1')).toContain(
            '(D:20270102030405Z)',
        );
        expect(source).toContain(`(${REPORT_TITLE})`);
    });

    it('stays on one page with every field at its longest', async () => {
        const report = sampleReport();
        const words = (length: number) =>
            'screening '.repeat(Math.ceil(length / 10)).slice(0, length - 1) + '.';
        report.patient = {
            id: 'I'.repeat(64),
            name: words(128),
            age: words(32),
            exam_date: words(32),
        };
        report.referral = words(200);
        report.explanation = words(1000);
        report.disclaimer = words(600);
        for (const eye of ['OD', 'OS'] as const) {
            report.eyes[eye].va = words(32);
            report.eyes[eye].bcva = words(32);
            report.eyes[eye].quality = words(48);
            for (const finding of report.eyes[eye].findings) {
                finding.text = words(64);
                finding.confidence_text = '100.0';
            }
        }
        const { pdf } = await renderer.render(report, photos);
        expect(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
        expect(pdfFlatText(pdf)).toContain(report.explanation);
        expect(pdfFlatText(pdf)).toContain(report.disclaimer);
    });

    it('makes the text smaller rather than spill onto a second page', async () => {
        const report = sampleReport();
        // Long unbroken words wrap a character at a time and take the most lines.
        const long = (length: number) => 'W'.repeat(length);
        report.patient = {
            id: long(64),
            name: long(128),
            age: long(32),
            exam_date: long(32),
        };
        report.referral = long(200);
        report.explanation = long(1000);
        report.disclaimer = long(600);
        for (const eye of ['OD', 'OS'] as const) {
            report.eyes[eye].va = long(32);
            report.eyes[eye].bcva = long(32);
            report.eyes[eye].quality = long(48);
            for (const finding of report.eyes[eye].findings) finding.text = long(64);
        }
        const { pdf } = await renderer.render(report, photos);
        expect(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
    });

    it('says it does not fit, rather than give two pages, when even the smallest text is too big', async () => {
        const report = sampleReport();
        report.explanation = 'screening '.repeat(1500); // far past the contract's limit
        await expect(renderer.render(report, photos)).rejects.toBeInstanceOf(ReportDoesNotFitError);
    });

    it('keeps one page when a word is too long for its cell', async () => {
        const report = sampleReport();
        report.patient.name = 'N'.repeat(128);
        report.eyes.OD.findings[0].text = 'W'.repeat(64);
        report.explanation = 'E'.repeat(1000);
        const { pdf } = await renderer.render(report, photos);
        expect(pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
    });

    it('prints a placeholder for a character the font lacks, and counts it', async () => {
        const report = sampleReport();
        report.patient.name = 'மீனா DEVI'; // four Tamil code points, none in the font
        const { pdf, unprintable } = await renderer.render(report, photos);
        expect(unprintable).toBe(4);
        expect(pdfText(pdf).split('\n')).toContain('���� DEVI');
    });

    it('prints accented Latin names as they are', async () => {
        const report = sampleReport();
        report.patient.name = 'Renée Ångström-Müller';
        const { pdf, unprintable } = await renderer.render(report, photos);
        expect(unprintable).toBe(0);
        expect(pdfText(pdf).split('\n')).toContain('Renée Ångström-Müller');
    });

    it('marks a flagged finding in the flag colour and bold', async () => {
        const source = (await renderer.render(sampleReport(), photos)).pdf.toString('latin1');
        // #B00020 as PDF fill colour components.
        expect(source).toMatch(/0\.69\d* 0 0\.12\d* scn/);
        const unflagged = sampleReport();
        for (const eye of ['OD', 'OS'] as const)
            for (const finding of unflagged.eyes[eye].findings) finding.flagged = false;
        expect((await renderer.render(unflagged, photos)).pdf.toString('latin1')).not.toMatch(
            /0\.69\d* 0 0\.12\d* scn/,
        );
    });

    it('adds the optional note', async () => {
        const { pdf } = await renderer.render(sampleReport(), photos, {
            note: 'SAMPLE. Synthetic data. Not a patient.',
        });
        expect(pdfText(pdf).split('\n')).toContain('SAMPLE. Synthetic data. Not a patient.');
        expect(pdfText((await renderer.render(sampleReport(), photos)).pdf)).not.toContain(
            'SAMPLE.',
        );
    });

    it('fails on a photograph that is not an image', async () => {
        await expect(
            renderer.render(sampleReport(), { OD: Buffer.from('not a jpeg'), OS: OS_JPEG }),
        ).rejects.toThrow();
    });

    // The report logo is a copy of the operator page's logo file.
    it('draws the same logo mark as the operator page', () => {
        const svg = readFileSync(
            path.join(__dirname, '..', 'src', 'presentation', 'ui', 'logo-mark.svg'),
            'utf8',
        );
        expect(svg).toContain(` d="${LOGO_GLYPH_PATH}"`);
        expect(svg).toContain(`fill="${LOGO_TILE.fill}"`);
        expect(svg).toContain(`stroke="${LOGO_TILE.stroke}"`);
        expect(svg).toContain(`rx="${LOGO_TILE.radius}"`);
    });
});
