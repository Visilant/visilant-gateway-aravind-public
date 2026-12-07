// Synthetic data for the screening report tests. Nothing here is a patient.
import type { AiAssessment } from '../src/domain/assessment';
import type { ReportFinding, ReportModule, ScreeningReport } from '../src/domain/report';

// Two tiny drawings of an eye (64x48 and 48x64 pixels), made with ImageMagick. Real JPEG
// files, so the PDF that embeds them opens in any viewer.
export const OD_JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAwAEADASIAAhEBAxEB/8QAGQABAAMBAQAAAAAAAAAAAAAAAAQFBwMB/8QAKRAAAQQCAAUDBAMAAAAAAAAAAQACAwQFERIhMUFRYXGRExQiMkKBof/EABgBAQEBAQEAAAAAAAAAAAAAAAIAAwQB/8QAGhEAAgMBAQAAAAAAAAAAAAAAAAECESEDEv/aAAwDAQACEQMRAD8AuERFwHcEUiCjYnALGaaf5O5BSH4wQxmSzaiiYOrj0H9nSSi2FySK9FPix8dhnHUuwzN8tOx8glcpsfZiBPBxgd281ODRKSZFREREFaYqox7TPK3i56aD091Vq4xFlpi+3cdOadt9Qnzq9BO6wnzSshhfNIdMjaXOPgDmsmy2Us5W46xYcdbPAzfJg8BavZhbZqy13/rKwsPsRpZFdpz0LclayzhkYdHwfUei1mZQFK5YoWW2Kshjkb3HceD5C1jGXG5DG17bQB9VgJA7HuPnayOGKSeVsULHPkedNa0bJK1nDUjjsRWqO1xRs/LXTiPM/wCkqgezOeUqMfE6djdPbzdruFTK9ydlsVd0YP5vGtenlUSz6VeD53WhAdHY6oizNCdBlJ4wA/Ug9evylubHZBgbfoiTXQ8iR7HkQoKJqbB4RLpnE448VCgGP1riP7fJ2V1myszwRG1sY89Sq9Fe2XhHrnOc4ucSSepK8REBn//Z',
    'base64',
);
export const OS_JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCABAADADASIAAhEBAxEB/8QAGgABAQACAwAAAAAAAAAAAAAAAAYCBQEDBP/EACkQAAICAQIFAwQDAAAAAAAAAAECAAMEETEFBhIhQVFxgRQysdEjYaH/xAAXAQEBAQEAAAAAAAAAAAAAAAAAAwIE/8QAGhEBAQADAQEAAAAAAAAAAAAAAAIBEhMRIf/aAAwDAQACEQMRAD8A3ERE4HcREQEREBABJ0A1Mzpra61a13Y6SgxsWrGTRFHV5Y7mbmM0xV6tImFlPtS/z2/MPg5Sb0t8d/xNHzZzRmJxC3A4fcaa6T0u6fczee/jTbtPHy/zXn4ubVTnZDX4rsFY2HVk18g7yvDHiXbKhZWUkMCCPBE4lNdRVenTaoPofIk/lUHGvasnUbg+okqjVWb2Y49povS0DXpO39SjptS6sPWwIP8AkmJlXY9TdVbsp9QYi9So2TvOHAsrF4pfm00vZi3sbCyjXoY7g+nfv8zwcv8AAsri2bV/C4xQwNlpGi6eQD5MvE4plLuyt7r+py/FcltuhfZf3L9seI8ct07rWhd2CqNyZP52R9Tklx9oGi+067brbjra7N7mdcjd7fFYjUiIk1CIiAiIgf/Z',
    'base64',
);

const finding = (
    module: ReportModule,
    heading: string,
    label: string,
    text: string,
    confidence: string,
    flagged = false,
): ReportFinding => ({ module, heading, label, text, confidence_text: confidence, flagged });

// The worked example of docs/report.md. A function, so a test can change its copy.
export function sampleReport(): ScreeningReport {
    return {
        schema_version: 1,
        config_version: 1,
        generated_at: '2026-12-01T09:31:07.000Z',
        patient: { id: 'SYNTHETIC-1', name: 'SAMPLE PATIENT', age: '65', exam_date: '1 Dec 2026' },
        eyes: {
            OD: {
                capture_id: 'capture-od-white',
                va: 'Hand movements',
                bcva: 'Hand movements',
                quality: 'Acceptable image',
                findings: [
                    finding('pterygium', 'Pterygium', 'negative', 'Normal', '98'),
                    finding('cornea', 'Cornea', 'normal', 'Clear', '95'),
                    finding('lens', 'Lens', 'mature', 'Mature cataract', '98', true),
                ],
            },
            OS: {
                capture_id: 'capture-os-white',
                va: '6/24',
                bcva: '6/9P',
                quality: 'Acceptable image',
                findings: [
                    finding('pterygium', 'Pterygium', 'negative', 'Normal', '96'),
                    finding('cornea', 'Cornea', 'normal', 'Clear', '91'),
                    finding('lens', 'Lens', 'immature', 'Immature cataract', '89', true),
                ],
            },
        },
        primary_eye: 'OD',
        level: 'prompt',
        rule_id: 'cataract',
        referral: 'Prompt referral within 4 weeks for cataract surgery evaluation',
        explanation:
            'The model prediction of likely mature cataract in the right eye is consistent with the markedly reduced ' +
            'vision (hand movements). AAO guidelines note that visually significant cataracts are typically referred for ' +
            'surgical evaluation when BCVA \u22646/12.',
        disclaimer:
            'This AI-assisted screening is a clinical decision support tool and must not be used as a final diagnosis. ' +
            'All results require validation by a licensed ophthalmologist through a comprehensive clinical examination and ' +
            'appropriate ancillary testing.',
    };
}

const task = (label: string, labels: string[], confidence: number) => ({
    label,
    confidence,
    probabilities: Object.fromEntries(
        labels.map(name => [
            name,
            name === label ? confidence : (1 - confidence) / (labels.length - 1),
        ]),
    ),
});

// A ready AI result with the given labels, valid for isAiAssessment.
export function readyAssessment(
    lens: string,
    cornea = 'normal',
    pterygium = 'negative',
): AiAssessment {
    const positive = pterygium === 'positive';
    return {
        schemaVersion: 1,
        status: 'ready',
        modelRevision: 'models-v1',
        modelManifestSha256: 'a'.repeat(64),
        assessedAt: '2026-12-01T09:30:00.000Z',
        elapsedMs: 120,
        cornea: task(cornea, ['normal', 'active_infection', 'scar'], 0.95),
        lens: task(lens, ['clear', 'immature', 'mature', 'pciol', 'abstain'], 0.98),
        pterygium: {
            ...task(pterygium, ['negative', 'positive'], 0.98),
            positive,
            positiveThreshold: 0.5,
        },
    };
}

// The text a PDF from ReportPdfRenderer shows, one line per text run. The renderer writes
// uncompressed PDF, so the page content and the fonts' glyph-to-character maps can be
// read directly. This is not a general PDF reader.
export function pdfText(pdf: Buffer): string {
    const source = pdf.toString('latin1');
    const objects = new Map<string, string>();
    for (const match of source.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g))
        objects.set(match[1], match[2]);

    const maps = new Map<string, string[]>(); // font resource name -> glyph index -> text
    for (const body of objects.values()) {
        const fontDictionary = /\/Font <<([^>]*)>>/.exec(body);
        if (!fontDictionary) continue;
        for (const [, name, id] of fontDictionary[1].matchAll(/\/(F\d+) (\d+) 0 R/g)) {
            const toUnicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(id) ?? '');
            const cmap = toUnicode ? (objects.get(toUnicode[1]) ?? '') : '';
            const glyphs: string[] = [];
            for (const [, start, list] of cmap.matchAll(
                /<([0-9a-f]{4})> <[0-9a-f]{4}> \[([^\]]*)\]/gi,
            )) {
                [...list.matchAll(/<([0-9a-f]+)>/gi)].forEach(([, hex], index) => {
                    const units = hex.match(/.{4}/g) ?? [];
                    glyphs[parseInt(start, 16) + index] = String.fromCharCode(
                        ...units.map(unit => parseInt(unit, 16)),
                    );
                });
            }
            maps.set(name, glyphs);
        }
    }

    const lines: string[] = [];
    let font = '';
    for (const [, selected, run] of source.matchAll(
        /\/(F\d+) [\d.]+ Tf|\[((?:<[0-9a-f]*>|[-\d.\s])*)\] TJ/gi,
    )) {
        if (selected) {
            font = selected;
            continue;
        }
        const glyphs = maps.get(font) ?? [];
        lines.push(
            [...run.matchAll(/<([0-9a-f]*)>/gi)]
                .flatMap(([, hex]) => hex.match(/.{4}/g) ?? [])
                .map(code => glyphs[parseInt(code, 16)] ?? '?')
                .join(''),
        );
    }
    return lines.join('\n');
}

// The same text with every line break and run of spaces as one space, for finding a
// sentence that the page wraps over several lines.
export function pdfFlatText(pdf: Buffer): string {
    return pdfText(pdf).replace(/\s+/g, ' ');
}
