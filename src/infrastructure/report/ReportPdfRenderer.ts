import { readFileSync } from 'fs';
import { Service } from 'typedi';
import { REPORT_EYES, type ReportEye, type ScreeningReport } from '../../domain/report';
import { LOGO_GLYPH_FILL, LOGO_GLYPH_PATH, LOGO_TILE, LOGO_VIEWBOX } from './logo';

// Renders the screening report as one A4 page, laid out like the sample Visilant report:
// logo, Patient Info, Eye Examination (VA, BCVA, photograph, image quality), AI-Supported
// Analysis (three findings with confidence, referral, explanation) and the disclaimer.
//
// It prints the strings it is given and decides nothing. The output depends only on its
// arguments: no clock, no random values and no compression, so the same report and
// photographs always give the same bytes.
//
// The input holds PATIENT DATA. Nothing here logs.

export const REPORT_TITLE = 'Visilant screening report';

// Arimo has the metrics of Arial, which the sample report uses, and is embedded in the
// PDF, so the page looks the same in every viewer. The files ship in the npm package, so
// they are in the Windows bundle without a packaging step.
//
// pdfkit and the fonts are loaded at the first render, not when this module is imported.
// The whole gateway imports this module at start-up; a problem with either package must
// cost a report, never the start of the gateway.
type FontName = 'regular' | 'bold';
interface Fonts {
    path: string;
    data: Record<FontName, Buffer>;
}
let loadedFonts: Fonts | null = null;
function fonts(): Fonts {
    if (!loadedFonts) {
        const regular = require.resolve('@expo-google-fonts/arimo/400Regular/Arimo_400Regular.ttf');
        const bold = require.resolve('@expo-google-fonts/arimo/700Bold/Arimo_700Bold.ttf');
        loadedFonts = {
            path: regular,
            data: { regular: readFileSync(regular), bold: readFileSync(bold) },
        };
    }
    return loadedFonts;
}

// All lengths are PDF points (1/72 inch). A4 is 595.28 x 841.89.
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = { x: 45, top: 44, bottom: 40 };
const CONTENT_WIDTH = PAGE.width - 2 * MARGIN.x;
const SIZE = { body: 9.5, heading: 11.25, brand: 22.5, footer: 7.9, note: 6.5 };
const COLOR = {
    text: '#111111',
    heading: '#2D6BD1',
    border: '#333333',
    flag: '#B00020',
    footer: '#444444',
    rule: '#999999',
    note: '#888888',
};
const PAD = { x: 4.5, y: 3.5 };
const BORDER = 0.75;
const LABEL_WIDTH = 104;
const LOGO_SIZE = 27;
const GAP = {
    afterBrand: 16,
    beforeHeading: 10,
    afterHeading: 4,
    beforeFooter: 13.5,
    patientLabel: 88,
};
// The photograph row takes the space the text leaves, between these bounds.
const PHOTO = { min: 40, max: 220 };
const REPLACEMENT = '�';

type Align = 'left' | 'center' | 'right';
interface Cell {
    text: string;
    width: number;
    bold?: boolean;
    align?: Align;
    color?: string;
}
interface Glyphs {
    hasGlyphForCodePoint(codePoint: number): boolean;
}
interface Photo {
    image: { width: number; height: number };
}
// pdfkit can open an image once and place it later; its type definitions leave that out.
interface ImageOpener {
    openImage(source: Buffer): Photo['image'];
}

export interface RenderedReport {
    pdf: Buffer;
    // Characters the report font cannot print, replaced by a placeholder. Never the text.
    unprintable: number;
}

export interface RenderOptions {
    // Small grey text at the top right, for example to mark a sample as synthetic.
    note?: string;
}

// The text sizes tried in turn, as a share of the normal size. A result at the longest
// lengths the contract allows fits at the smallest; the photographs shrink first anyway.
export const TEXT_SCALES = [1, 0.9, 0.8, 0.7, 0.6] as const;

// The report does not fit on one page even at the smallest text size. Trying again
// cannot help: the same strings give the same page.
export class ReportDoesNotFitError extends Error {
    constructor() {
        super('the screening report does not fit on one page, even with the smallest text');
    }
}

class Overflowed extends Error {}

@Service()
export class ReportPdfRenderer {
    // `photos` are upright JPEG files without EXIF data, already scaled for the page.
    // The text is made smaller until the page holds everything.
    async render(
        report: ScreeningReport,
        photos: Record<ReportEye, Buffer>,
        options: RenderOptions = {},
    ): Promise<RenderedReport> {
        for (const scale of TEXT_SCALES) {
            try {
                return await this.renderAt(report, photos, options, scale);
            } catch (err) {
                if (!(err instanceof Overflowed)) throw err;
            }
        }
        throw new ReportDoesNotFitError();
    }

    private async renderAt(
        report: ScreeningReport,
        photos: Record<ReportEye, Buffer>,
        options: RenderOptions,
        scale: number,
    ): Promise<RenderedReport> {
        const { default: PDFDocument } = await import('pdfkit');
        const font = fonts();
        return new Promise<RenderedReport>((resolve, reject) => {
            try {
                const created = new Date(report.generated_at);
                const doc = new PDFDocument({
                    size: 'A4',
                    margins: { top: 0, bottom: 0, left: 0, right: 0 },
                    compress: false,
                    pdfVersion: '1.4',
                    lang: 'en',
                    displayTitle: true,
                    font: font.path,
                    info: {
                        Title: REPORT_TITLE,
                        Author: 'Visilant',
                        Creator: 'Visilant gateway',
                        Producer: 'Visilant gateway (PDFKit)',
                        CreationDate: created,
                        ModDate: created,
                    },
                });
                const chunks: Buffer[] = [];
                let pages = 0;
                let unprintable = 0;
                doc.on('data', (chunk: Buffer) => chunks.push(chunk));
                doc.on('error', reject);
                doc.on('end', () => {
                    if (pages > 0) reject(new Overflowed());
                    else resolve({ pdf: Buffer.concat(chunks), unprintable });
                });
                // The first page exists already; any further page means the layout overflowed.
                doc.on('pageAdded', () => {
                    pages++;
                });
                new Page(
                    doc,
                    font.data,
                    count => {
                        unprintable += count;
                    },
                    scale,
                ).draw(report, photos, options);
                doc.end();
            } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }
}

class Page {
    private readonly glyphs: Glyphs | null;
    private readonly size: typeof SIZE;

    constructor(
        private readonly doc: PDFKit.PDFDocument,
        fontData: Record<FontName, Buffer>,
        private readonly countUnprintable: (count: number) => void,
        scale: number,
    ) {
        // The text of the report shrinks; the brand and the note keep their size.
        this.size = {
            ...SIZE,
            body: SIZE.body * scale,
            heading: SIZE.heading * scale,
            footer: SIZE.footer * scale,
        };
        doc.registerFont('regular', fontData.regular);
        doc.registerFont('bold', fontData.bold);
        doc.font('regular');
        // The embedded font object, used only to ask which characters it can draw.
        const face = (doc as unknown as { _font?: { font?: Partial<Glyphs> } })._font?.font;
        this.glyphs = typeof face?.hasGlyphForCodePoint === 'function' ? (face as Glyphs) : null;
    }

    draw(report: ScreeningReport, photos: Record<ReportEye, Buffer>, options: RenderOptions): void {
        const doc = this.doc;
        const images = Object.fromEntries(
            REPORT_EYES.map(eye => [
                eye,
                { image: (doc as unknown as ImageOpener).openImage(photos[eye]) },
            ]),
        ) as Record<ReportEye, Photo>;
        const eyeWidth = (CONTENT_WIDTH - LABEL_WIDTH) / 2;
        const findingWidth = (CONTENT_WIDTH - LABEL_WIDTH) / 4;
        const label = (text: string): Cell => ({
            text,
            width: LABEL_WIDTH,
            bold: true,
            align: 'right',
        });
        const perEye = (value: (eye: ReportEye) => string, bold = false): Cell[] =>
            REPORT_EYES.map(eye => ({ text: value(eye), width: eyeWidth, bold }));

        const examinationTop: Cell[][] = [
            [{ text: '', width: LABEL_WIDTH }, ...perEye(eye => eye, true)],
            [label('VA:'), ...perEye(eye => report.eyes[eye].va)],
            [label('BCVA:'), ...perEye(eye => report.eyes[eye].bcva)],
        ];
        const qualityRow: Cell[] = [
            label('Image quality score:'),
            ...perEye(eye => report.eyes[eye].quality),
        ];
        const analysis: Cell[][] = [
            [
                { text: '', width: LABEL_WIDTH },
                ...REPORT_EYES.flatMap(eye => [
                    { text: eye, width: findingWidth, bold: true },
                    { text: 'Confidence', width: findingWidth, bold: true },
                ]),
            ],
            ...report.eyes.OD.findings.map((row, index): Cell[] => [
                label(`${row.heading}:`),
                ...REPORT_EYES.flatMap((eye): Cell[] => {
                    const finding = report.eyes[eye].findings[index];
                    return [
                        {
                            text: finding.text,
                            width: findingWidth,
                            ...(finding.flagged ? { bold: true, color: COLOR.flag } : {}),
                        },
                        { text: `${finding.confidence_text}%`, width: findingWidth },
                    ];
                }),
            ]),
            [label('Referral:'), { text: report.referral, width: CONTENT_WIDTH - LABEL_WIDTH }],
            [
                label('Explanation:'),
                { text: report.explanation, width: CONTENT_WIDTH - LABEL_WIDTH, align: 'left' },
            ],
        ];
        const patient: Array<[string, string]> = [
            ['Patient ID:', report.patient.id],
            ['Patient name:', report.patient.name],
            ['Patient age:', report.patient.age],
            ['Date of exam:', report.patient.exam_date],
        ];

        // Everything except the photograph row has a height fixed by its text. Measure it
        // all first, then give the photographs what is left of the page.
        const headingHeight = this.textHeight('X', CONTENT_WIDTH, 'bold', this.size.heading);
        const section = GAP.beforeHeading + headingHeight + GAP.afterHeading;
        const patientWidth = CONTENT_WIDTH - PAD.x - GAP.patientLabel;
        const patientHeights = patient.map(
            ([, value]) => this.textHeight(value, patientWidth, 'regular', this.size.body) + 1.2,
        );
        const footerHeight =
            GAP.beforeFooter +
            4.5 +
            this.textHeight(report.disclaimer, CONTENT_WIDTH, 'regular', this.size.footer);
        const rowsHeight = [...examinationTop, qualityRow, ...analysis].reduce(
            (sum, row) => sum + this.rowHeight(row),
            0,
        );
        const fixed =
            MARGIN.top +
            LOGO_SIZE +
            GAP.afterBrand +
            (headingHeight + GAP.afterHeading) +
            patientHeights.reduce((sum, height) => sum + height, 0) +
            2 * section +
            rowsHeight +
            footerHeight +
            MARGIN.bottom;
        const photoWidth = eyeWidth - 2 * PAD.x;
        const natural = Math.max(
            ...REPORT_EYES.map(
                eye => (photoWidth * images[eye].image.height) / images[eye].image.width,
            ),
        );
        const photoHeight = Math.max(
            PHOTO.min,
            Math.min(PHOTO.max, natural, PAGE.height - fixed - 2 * PAD.x),
        );

        let y = MARGIN.top;
        this.brand(y, options.note);
        y += LOGO_SIZE + GAP.afterBrand;

        y = this.heading('Patient Info:', y);
        patient.forEach(([name, value], index) => {
            this.text(
                name,
                MARGIN.x + PAD.x,
                y,
                GAP.patientLabel,
                'bold',
                this.size.body,
                'left',
                COLOR.text,
            );
            this.text(
                value,
                MARGIN.x + PAD.x + GAP.patientLabel,
                y,
                patientWidth,
                'regular',
                this.size.body,
                'left',
                COLOR.text,
            );
            y += patientHeights[index];
        });

        y = this.heading('Eye Examination:', y + GAP.beforeHeading);
        for (const row of examinationTop) y = this.row(row, y);
        y = this.photoRow(images, y, photoHeight + 2 * PAD.x, eyeWidth);
        y = this.row(qualityRow, y);

        y = this.heading('AI-Supported Analysis:', y + GAP.beforeHeading);
        for (const row of analysis) y = this.row(row, y);

        y += GAP.beforeFooter;
        doc.moveTo(MARGIN.x, y)
            .lineTo(MARGIN.x + CONTENT_WIDTH, y)
            .lineWidth(BORDER)
            .strokeColor(COLOR.rule)
            .stroke();
        this.text(
            report.disclaimer,
            MARGIN.x,
            y + 4.5,
            CONTENT_WIDTH,
            'regular',
            this.size.footer,
            'left',
            COLOR.footer,
        );
    }

    // The logo tile and the word "Visilant", centred together.
    private brand(y: number, note: string | undefined): void {
        const doc = this.doc;
        const word = 'Visilant';
        doc.font('bold').fontSize(this.size.brand);
        const wordWidth = doc.widthOfString(word);
        const gap = 8;
        const x = MARGIN.x + (CONTENT_WIDTH - (LOGO_SIZE + gap + wordWidth)) / 2;
        const scale = LOGO_SIZE / LOGO_VIEWBOX;
        doc.save().translate(x, y).scale(scale);
        doc.roundedRect(LOGO_TILE.x, LOGO_TILE.y, LOGO_TILE.size, LOGO_TILE.size, LOGO_TILE.radius)
            .lineWidth(LOGO_TILE.strokeWidth)
            .fillAndStroke(LOGO_TILE.fill, LOGO_TILE.stroke);
        doc.path(LOGO_GLYPH_PATH).fill(LOGO_GLYPH_FILL);
        doc.restore();
        const wordHeight = doc.font('bold').fontSize(this.size.brand).currentLineHeight(true);
        this.text(
            word,
            x + LOGO_SIZE + gap,
            y + (LOGO_SIZE - wordHeight) / 2,
            wordWidth + 2,
            'bold',
            this.size.brand,
            'left',
            COLOR.text,
        );
        if (note) {
            const width = (CONTENT_WIDTH - (LOGO_SIZE + gap + wordWidth)) / 2 - 8;
            const height = this.textHeight(note, width, 'regular', this.size.note);
            this.text(
                note,
                MARGIN.x + CONTENT_WIDTH - width,
                y + (LOGO_SIZE - height) / 2,
                width,
                'regular',
                this.size.note,
                'right',
                COLOR.note,
            );
        }
    }

    private heading(text: string, y: number): number {
        this.text(
            text,
            MARGIN.x,
            y,
            CONTENT_WIDTH,
            'bold',
            this.size.heading,
            'left',
            COLOR.heading,
        );
        return (
            y + this.textHeight(text, CONTENT_WIDTH, 'bold', this.size.heading) + GAP.afterHeading
        );
    }

    private rowHeight(cells: Cell[]): number {
        const tallest = Math.max(
            ...cells.map(cell =>
                this.textHeight(
                    cell.text || 'X',
                    cell.width - 2 * PAD.x,
                    cell.bold ? 'bold' : 'regular',
                    this.size.body,
                ),
            ),
        );
        return tallest + 2 * PAD.y;
    }

    // One table row: a box per cell, the text centred vertically in it.
    private row(cells: Cell[], y: number): number {
        const height = this.rowHeight(cells);
        let x = MARGIN.x;
        for (const cell of cells) {
            this.box(x, y, cell.width, height);
            if (cell.text) {
                const font: FontName = cell.bold ? 'bold' : 'regular';
                const inner = cell.width - 2 * PAD.x;
                const textHeight = this.textHeight(cell.text, inner, font, this.size.body);
                this.text(
                    cell.text,
                    x + PAD.x,
                    y + (height - textHeight) / 2,
                    inner,
                    font,
                    this.size.body,
                    cell.align ?? 'center',
                    cell.color ?? COLOR.text,
                );
            }
            x += cell.width;
        }
        return y + height;
    }

    private photoRow(
        images: Record<ReportEye, Photo>,
        y: number,
        height: number,
        eyeWidth: number,
    ): number {
        const doc = this.doc;
        const labelText = 'Image:';
        this.box(MARGIN.x, y, LABEL_WIDTH, height);
        const labelHeight = this.textHeight(
            labelText,
            LABEL_WIDTH - 2 * PAD.x,
            'bold',
            this.size.body,
        );
        this.text(
            labelText,
            MARGIN.x + PAD.x,
            y + (height - labelHeight) / 2,
            LABEL_WIDTH - 2 * PAD.x,
            'bold',
            this.size.body,
            'right',
            COLOR.text,
        );
        REPORT_EYES.forEach((eye, index) => {
            const x = MARGIN.x + LABEL_WIDTH + index * eyeWidth;
            this.box(x, y, eyeWidth, height);
            doc.image(images[eye].image as unknown as string, x + PAD.x, y + PAD.x, {
                fit: [eyeWidth - 2 * PAD.x, height - 2 * PAD.x],
                align: 'center',
                valign: 'center',
            });
        });
        return y + height;
    }

    private box(x: number, y: number, width: number, height: number): void {
        this.doc.rect(x, y, width, height).lineWidth(BORDER).strokeColor(COLOR.border).stroke();
    }

    private textHeight(text: string, width: number, font: FontName, size: number): number {
        return this.doc
            .font(font)
            .fontSize(size)
            .heightOfString(this.printable(text, false), { width });
    }

    private text(
        text: string,
        x: number,
        y: number,
        width: number,
        font: FontName,
        size: number,
        align: Align,
        color: string,
    ): void {
        this.doc
            .font(font)
            .fontSize(size)
            .fillColor(color)
            .text(this.printable(text, true), x, y, { width, align });
    }

    // A character the font has no glyph for would print as an empty box, and a control
    // character would break the line. Both become the replacement character.
    private printable(text: string, count: boolean): string {
        let replaced = 0;
        let out = '';
        for (const char of text) {
            const codePoint = char.codePointAt(0)!;
            const control =
                codePoint < 0x20 ||
                (codePoint >= 0x7f && codePoint <= 0x9f) ||
                codePoint === 0x2028 ||
                codePoint === 0x2029;
            if (
                control ||
                (this.glyphs !== null &&
                    codePoint !== 0x20 &&
                    !this.glyphs.hasGlyphForCodePoint(codePoint))
            ) {
                out += REPLACEMENT;
                replaced++;
            } else out += char;
        }
        if (count && replaced) this.countUnprintable(replaced);
        return out;
    }
}
