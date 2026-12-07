// Renders the sample screening report in docs/samples from made-up data:
//
//     npx ts-node dev/report-sample.ts [output.pdf]
//
// The patient, the findings and the two "photographs" (drawings made here with
// ImageMagick) are synthetic. The report result is the example in docs/report.md.
import 'reflect-metadata';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { ScreeningReport } from '../src/domain/report';
import { ReportPdfRenderer } from '../src/infrastructure/report/ReportPdfRenderer';

// The example in docs/report.md, read from that page so the sample cannot drift from it.
function documentedExample(): ScreeningReport {
    const page = readFileSync(path.join(__dirname, '..', 'docs', 'report.md'), 'utf8');
    const block = /### Full example\s+```json\r?\n([\s\S]*?)\r?\n```/.exec(page);
    if (!block) throw new Error('docs/report.md has no "Full example" JSON block');
    return JSON.parse(block[1]) as ScreeningReport;
}

// A drawing of an eye, scaled the way the gateway scales a photograph for the report.
function drawEye(file: string, lens: string): void {
    execFileSync(process.env.MAGICK_BIN || 'magick', [
        '-size',
        '1600x1200',
        'xc:#C89F78',
        '-fill',
        '#F2EAE0',
        '-draw',
        'ellipse 800,600 560,300 0,360',
        '-fill',
        '#5A3A1E',
        '-draw',
        'circle 800,600 800,380',
        '-fill',
        lens,
        '-draw',
        'circle 800,600 800,500',
        '-fill',
        '#FFFFFF',
        '-draw',
        'circle 730,530 730,512',
        '-resize',
        '1024x1024>',
        '-strip',
        '-interlace',
        'none',
        '-sampling-factor',
        '4:2:0',
        '-quality',
        '82',
        file,
    ]);
}

async function main(): Promise<void> {
    const output = path.resolve(
        process.argv[2] ??
            path.join(__dirname, '..', 'docs', 'samples', 'screening-report-sample.pdf'),
    );
    const work = mkdtempSync(path.join(os.tmpdir(), 'visilant-report-sample-'));
    try {
        drawEye(path.join(work, 'od.jpg'), '#D8D4C6');
        drawEye(path.join(work, 'os.jpg'), '#4A4A52');
        const photos = {
            OD: readFileSync(path.join(work, 'od.jpg')),
            OS: readFileSync(path.join(work, 'os.jpg')),
        };
        const { pdf } = await new ReportPdfRenderer().render(documentedExample(), photos, {
            note: 'SAMPLE. Synthetic data. Not a patient.',
        });
        mkdirSync(path.dirname(output), { recursive: true });
        writeFileSync(output, pdf);
        console.log(`wrote ${output} (${pdf.length} bytes)`);
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}

if (require.main === module) {
    main().catch((err: unknown) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
