import { mkdtempSync, rmSync, promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { Server } from 'http';
import { DataSource } from 'typeorm';
import Container from 'typedi';
import { GatewayServer } from '../src/presentation/server';
import { CONFIG, DATABASE, LOGGER } from '../src/tokens';
import { buildDataSourceOptions } from '../src/infrastructure/database/options';
import { AuthService } from '../src/application/services/AuthService';
import { ReportService } from '../src/application/services/ReportService';
import { SyncWorker } from '../src/application/services/SyncWorker';
import {
    DicomBuilder,
    DicomInspector,
    DicomStoreClient,
    WorklistClient,
    type ReportSource,
} from '../src/infrastructure/dicom';
import type { GatewayConfig } from '../src/config';
import { OD_JPEG, OS_JPEG, pdfFlatText, readyAssessment, sampleReport } from './report-fixtures';

// The report contract over HTTP, with the DICOM tools replaced: a capture's "DICOM file"
// here is a JSON note of what the phone sent, which the fake inspector reads back.
let server: Server, database: DataSource, directory: string, base: string;
const store = { store: jest.fn() };
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const order = { accession_number: 'SYNTH-0001', study_instance_uid: '1.2.3.4', step_id: 'STEP-1' };
const entry = {
    accession_number: order.accession_number,
    study_instance_uid: order.study_instance_uid,
    patient_id: 'SYNTHETIC-1',
    patient_name: 'SAMPLE^PATIENT',
    patient_birth_date: '19610315',
    scheduled: { step_id: order.step_id },
};
const CAPTURES = ['capture-od-white', 'capture-os-white'];

async function request(
    route: string,
    options: { method?: string; body?: unknown; token?: string } = {},
) {
    const token = options.token ?? 'SYNTHETIC';
    const response = await fetch(base + route, {
        method: options.method ?? (options.body ? 'POST' : 'GET'),
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    let json: any = null;
    try {
        json = JSON.parse(bytes.toString('utf8'));
    } catch {
        /* a PDF */
    }
    return { status: response.status, json, bytes, headers: response.headers };
}

const putReport = (id: string, body: unknown, token?: string) =>
    request(`/screenings/${id}/report`, { method: 'PUT', body, token });

async function upload(key: string, laterality: 'R' | 'L', lens: string) {
    const form = new FormData();
    form.append('file', new Blob(['synthetic JPEG'], { type: 'image/jpeg' }), 'eye.jpg');
    form.append('screening_id', 'screening-1');
    form.append('worklist_entry', JSON.stringify(entry));
    form.append('laterality', laterality);
    form.append('light', 'WHITE');
    form.append('ai_assessment', JSON.stringify(readyAssessment(lens)));
    const response = await fetch(base + '/captures', {
        method: 'POST',
        headers: { Authorization: 'Bearer SYNTHETIC', 'Idempotency-Key': key },
        body: form,
    });
    return response.status;
}

async function register() {
    const scope = (await request('/screenings/capabilities')).json.data.source_scope;
    return request('/screenings', {
        body: { id: 'screening-1', source_scope: scope, order, capture_ids: CAPTURES },
    });
}

beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'report-http-'));
    Container.reset();
    database = new DataSource(buildDataSourceOptions(':memory:'));
    await database.initialize();
    await database.runMigrations();
    const config = {
        centre_code: 'SYNTHETIC',
        listen_port: 0,
        storage_root: directory,
        study_uid_root: '1.2.826.0.1.3680043.10.1338',
        send_immediately: false,
        retention: 'KEEP',
        retention_keep_count: 10,
        max_send_attempts: 1,
        report: { send_to_pacs: true },
        mwl: {
            host: 'synthetic',
            port: 104,
            called_ae: 'W',
            calling_ae: 'V',
            vision: { va_od: '0010,4000' },
        },
    } as GatewayConfig;
    Container.set(CONFIG, config);
    Container.set(DATABASE, database);
    Container.set(LOGGER, logger);
    Container.set(AuthService, {
        authenticate: async (header: string) =>
            header === 'Bearer SYNTHETIC' ? { id: null } : null,
    } as never);
    Container.set(DicomStoreClient, store as never);
    Container.set(WorklistClient, { query: jest.fn().mockResolvedValue([]) } as never);
    Container.set(DicomBuilder, {
        build: async (_input: string, tags: Record<string, unknown>, target: string) => {
            await fs.writeFile(target, JSON.stringify(tags));
        },
        buildEncapsulatedPdf: async (pdf: string, _tags: unknown, target: string) => {
            await fs.copyFile(pdf, target);
        },
    } as never);
    Container.set(DicomInspector, {
        readReportSource: async (file: string): Promise<ReportSource> => {
            const tags = JSON.parse(await fs.readFile(file, 'utf8'));
            return {
                patientName: tags.patientName ?? null,
                patientId: tags.patientId ?? null,
                patientBirthDate: tags.patientBirthDate ?? null,
                patientSex: tags.patientSex ?? null,
                studyInstanceUid: tags.studyInstanceUid,
                accessionNumber: tags.accessionNumber,
                studyId: tags.studyId ?? null,
                studyDate: tags.studyDate ?? null,
                studyTime: tags.studyTime ?? null,
                referringPhysician: null,
                studyDescription: null,
                laterality: tags.laterality,
                assessment: tags.aiAssessment ?? null,
            };
        },
        extractScaledJpeg: async (file: string) =>
            JSON.parse(await fs.readFile(file, 'utf8')).laterality === 'R' ? OD_JPEG : OS_JPEG,
    } as never);
    store.store.mockReset();
    store.store.mockResolvedValue(undefined);
    server = await Container.get(GatewayServer).start();
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await database.destroy();
    Container.reset();
    rmSync(directory, { recursive: true, force: true });
});

test('the capability tells a phone that this gateway takes a report', async () => {
    expect((await request('/screenings/capabilities')).json.data).toMatchObject({
        screening_delivery: 1,
        screening_release: 1,
        report: 1,
    });
});

test('a report sent after registration waits for the captures, is built when the last one arrives, and reaches the PACS', async () => {
    expect((await register()).status).toBe(200);
    expect((await register()).json.data.report).toBeNull();

    const waiting = await putReport('screening-1', sampleReport());
    expect(waiting.status).toBe(200);
    expect(waiting.json.data).toEqual({
        state: 'WAITING',
        reason: null,
        schema_version: 1,
        config_version: 1,
        level: 'prompt',
        rule_id: 'cataract',
        primary_eye: 'OD',
        received_at: expect.any(String),
        filed_at: null,
        gateway_capture_id: null,
    });
    expect((await request('/screenings/screening-1/report/pdf')).status).toBe(404);

    expect(await upload('capture-od-white', 'R', 'mature')).toBe(200);
    expect((await request('/screenings/screening-1')).json.data.report.state).toBe('WAITING');
    expect(await upload('capture-os-white', 'L', 'immature')).toBe(200);

    // The build starts when the capture is accepted and does not hold up its answer.
    let status: any;
    for (
        let i = 0;
        i < 100 &&
        (status = (await request('/screenings/screening-1')).json.data).report.state === 'WAITING';
        i++
    )
        await new Promise(resolve => setTimeout(resolve, 20));
    expect(status.report).toMatchObject({
        state: 'PENDING',
        reason: null,
        gateway_capture_id: expect.any(String),
    });
    expect(status.state).toBe('AWAITING_PACS');
    // The screening still lists exactly its declared captures.
    expect(status.captures.map((capture: { capture_id: string }) => capture.capture_id)).toEqual(
        CAPTURES,
    );

    const pdf = await request('/screenings/screening-1/report/pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(pdf.headers.get('cache-control')).toBe('no-store');
    expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdfFlatText(pdf.bytes)).toContain(sampleReport().explanation);

    // A file that retention removed is a 404 with a message, never an empty 200.
    const pdfFile = path.join(directory, 'SYNTH-0001', 'screening-1.report.pdf');
    await fs.rename(pdfFile, `${pdfFile}.aside`);
    const gone = await request('/screenings/screening-1/report/pdf');
    expect(gone.status).toBe(404);
    expect(gone.json.error).toContain('no longer on disk');
    await fs.rename(`${pdfFile}.aside`, pdfFile);

    expect(await Container.get(SyncWorker).tick()).toEqual({ sent: 3, failed: 0 });
    const done = (await request('/screenings/screening-1')).json.data;
    expect(done).toMatchObject({ state: 'COMPLETED', report: { state: 'SENT' } });
    const sent = store.store.mock.calls.map(([file]) => path.basename(file as string));
    expect(sent).toContain('screening-1.report.dcm');

    // The report is listed with the captures, marked as a report, and never as a screening capture.
    const rows = (await request('/captures')).json.data;
    expect(rows.filter((row: { kind: string }) => row.kind === 'REPORT')).toHaveLength(1);
    expect(rows.filter((row: { kind: string }) => row.kind === 'IMAGE')).toHaveLength(2);

    // A repeat of the same result changes nothing.
    expect((await putReport('screening-1', sampleReport())).json.data.state).toBe('SENT');
    expect(
        (await putReport('screening-1', { ...sampleReport(), referral: 'Another referral' }))
            .status,
    ).toBe(409);
});

test('a report sent after the captures is answered at once and built straight after', async () => {
    await register();
    await upload('capture-od-white', 'R', 'mature');
    await upload('capture-os-white', 'L', 'immature');
    const answer = await putReport('screening-1', sampleReport());
    expect(answer.status).toBe(200);
    // The phone sends the photographs after this answer, so it does not wait for the PDF.
    expect(answer.json.data.state).toBe('WAITING');
    await Container.get(ReportService).idle();
    expect((await request('/screenings/screening-1')).json.data.report.state).toBe('PENDING');
});

test('a report that does not match the captures is answered with REJECTED and a reason, and the images are untouched', async () => {
    await register();
    await upload('capture-od-white', 'R', 'mature');
    await upload('capture-os-white', 'L', 'mature');
    const answer = await putReport('screening-1', sampleReport()); // says immature for the left eye
    expect(answer.status).toBe(200);
    await Container.get(ReportService).idle();
    expect((await request('/screenings/screening-1')).json.data.report).toMatchObject({
        state: 'REJECTED',
        reason: 'findings_mismatch',
    });
    expect((await request('/screenings/screening-1/report/pdf')).status).toBe(404);
    expect(await Container.get(SyncWorker).tick()).toEqual({ sent: 2, failed: 0 });
    expect((await request('/screenings/screening-1')).json.data).toMatchObject({
        state: 'COMPLETED',
        report: { state: 'REJECTED' },
    });
});

test('a PACS that refuses the report leaves the screening completed and the report failed', async () => {
    await register();
    await upload('capture-od-white', 'R', 'mature');
    await upload('capture-os-white', 'L', 'immature');
    await putReport('screening-1', sampleReport());
    await Container.get(ReportService).idle();
    store.store.mockImplementation(async (file: string) => {
        if (file.endsWith('.report.dcm'))
            throw new Error('DICOM C-STORE failed: SOP class not supported');
    });
    expect(await Container.get(SyncWorker).tick()).toEqual({ sent: 2, failed: 1 });
    expect((await request('/screenings/screening-1')).json.data).toMatchObject({
        state: 'COMPLETED',
        report: { state: 'FAILED', reason: 'delivery_failed' },
    });
    expect((await request('/health')).json.detail).toBe('1 captures need attention');
});

test('validation, authentication and unknown screenings', async () => {
    await register();
    expect((await putReport('screening-1', sampleReport(), '')).status).toBe(401);
    expect((await request('/screenings/screening-1/report/pdf', { token: '' })).status).toBe(401);
    expect((await putReport('no-such-screening', sampleReport())).status).toBe(404);
    expect((await request('/screenings/no-such-screening/report/pdf')).status).toBe(404);

    const canary = 'CANARY PATIENT\nNAME';
    const invalid = await putReport('screening-1', {
        ...sampleReport(),
        patient: { ...sampleReport().patient, name: canary },
        unexpected: canary,
    });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.json)).not.toContain('CANARY');
    expect(JSON.stringify(invalid.json.details)).toContain('unexpected');
    for (const body of [
        {},
        { ...sampleReport(), schema_version: 2 },
        { ...sampleReport(), eyes: { OD: sampleReport().eyes.OD } },
    ]) {
        expect((await putReport('screening-1', body)).status).toBe(400);
    }
    // Nothing invalid was stored.
    expect((await request('/screenings/screening-1')).json.data.report).toBeNull();
    expect(
        JSON.stringify(logger.error.mock.calls) + JSON.stringify(logger.warn.mock.calls),
    ).not.toContain('CANARY');
});

test('a released screening refuses a report', async () => {
    await register();
    expect(
        (await request('/screenings/screening-1/release', { body: { reason: 'RESHOOT' } })).status,
    ).toBe(200);
    const refused = await putReport('screening-1', sampleReport());
    expect(refused.status).toBe(409);
    expect(refused.json.error).toContain('released');
});
