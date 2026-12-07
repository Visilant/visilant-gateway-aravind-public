import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { DataSource } from 'typeorm';
import type { GatewayConfig } from '../src/config';
import {
    MAX_RENDER_ATTEMPTS,
    REPORT_PHOTO_LONG_EDGE,
    ReportConflictError,
    ReportPdfUnavailableError,
    ReportScreeningNotFoundError,
    ReportService,
} from '../src/application/services/ReportService';
import { RetentionService } from '../src/application/services/RetentionService';
import { ScreeningService } from '../src/application/services/ScreeningService';
import { SyncWorker } from '../src/application/services/SyncWorker';
import { sourceScope } from '../src/application/services/screeningIdentity';
import { reportFileKeys } from '../src/application/services/storageKeys';
import type { ScreeningReport } from '../src/domain/report';
import { CaptureStatus } from '../src/infrastructure/database/entities';
import { buildDataSourceOptions } from '../src/infrastructure/database/options';
import {
    CaptureRepository,
    ScreeningReportRepository,
} from '../src/infrastructure/database/repositories';
import { ScreeningRepository } from '../src/infrastructure/database/repositories/ScreeningRepository';
import { deriveUid, type ReportSource } from '../src/infrastructure/dicom';
import {
    ReportDoesNotFitError,
    ReportPdfRenderer,
} from '../src/infrastructure/report/ReportPdfRenderer';
import { LocalDiskStorage } from '../src/infrastructure/storage';
import { OD_JPEG, OS_JPEG, pdfFlatText, readyAssessment, sampleReport } from './report-fixtures';

const UID_ROOT = '1.2.826.0.1.3680043.10.1338';
const SCREENING = 'screening-1';
const ORDER = { accession_number: 'SYNTH-0001', study_instance_uid: '1.2.3.4', step_id: 'STEP-1' };
const CAPTURES = ['capture-od-white', 'capture-os-white', 'capture-od-blue'];

let root: string;
let database: DataSource;
let config: GatewayConfig;
let storage: LocalDiskStorage;
let captures: CaptureRepository;
let reports: ScreeningReportRepository;
let screeningRepository: ScreeningRepository;
let retention: RetentionService;
let service: ReportService;
let screenings: ScreeningService;
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const syncWorker = { tick: jest.fn() };
const builder = { buildEncapsulatedPdf: jest.fn() };
const inspector = { readReportSource: jest.fn(), extractScaledJpeg: jest.fn() };
// What the fake inspector reads from each photograph, by declared capture ID.
let sources: Record<string, ReportSource>;
let serial = 0;

function source(laterality: 'R' | 'L', lens: string | null): ReportSource {
    return {
        patientName: 'SAMPLE^PATIENT',
        patientId: 'SYNTHETIC-1',
        patientBirthDate: '19610315',
        patientSex: 'F',
        studyInstanceUid: ORDER.study_instance_uid,
        accessionNumber: ORDER.accession_number,
        studyId: ORDER.accession_number,
        studyDate: '20261201',
        studyTime: '093000',
        referringPhysician: 'SAMPLE^DOCTOR',
        studyDescription: 'Anterior segment imaging',
        laterality,
        assessment: lens ? readyAssessment(lens) : null,
    };
}

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
    return {
        centre_code: 'SYNTHETIC',
        storage_root: root,
        study_uid_root: UID_ROOT,
        send_immediately: true,
        retention: 'KEEP',
        retention_keep_count: 10,
        screening_expiry_days: 7,
        max_send_attempts: 3,
        report: { send_to_pacs: true },
        store: {},
        mwl: {
            host: 'mwl.test',
            port: 104,
            called_ae: 'W',
            calling_ae: 'V',
            vision: { va_od: '0010,4000' },
        },
        ...overrides,
    } as GatewayConfig;
}

function build(overrides: Partial<GatewayConfig> = {}): void {
    config = makeConfig(overrides);
    storage = new LocalDiskStorage(config);
    retention = new RetentionService(config, logger as never, captures, storage, reports);
    service = new ReportService(
        config,
        logger as never,
        reports,
        screeningRepository,
        captures,
        storage,
        inspector as never,
        builder as never,
        new ReportPdfRenderer(),
        retention,
        syncWorker as never,
    );
    screenings = new ScreeningService(config, logger as never, screeningRepository, service);
}

// PUT /screenings/:id/report answers before the build. Most tests want the state after the
// build, so they submit, wait for the report queue and read the status again.
async function submitted(
    ...args: Parameters<ReportService['submit']>
): ReturnType<ReportService['submit']> {
    await service.submit(...args);
    await service.idle();
    return (await service.statusFor(args[0]))!;
}

async function register(id = SCREENING, captureIds = CAPTURES, order = ORDER): Promise<void> {
    await screenings.register({
        id,
        source_scope: sourceScope(config),
        order,
        capture_ids: captureIds,
    });
}

// Accepts a capture the way CaptureService does: a file on disk and a queue row.
async function accept(
    clientId: string,
    status = CaptureStatus.PENDING,
    screeningId: string | null = SCREENING,
): Promise<void> {
    const key = `${ORDER.accession_number}/${clientId}.dcm`;
    await storage.write(key, `DICOM ${clientId}`);
    await captures.create({
        id: `gw-${clientId}`,
        client_capture_id: clientId,
        screening_id: screeningId,
        dicom_path: key,
        kind: 'IMAGE',
        status,
        study_instance_uid: ORDER.study_instance_uid,
        series_instance_uid: '1.2.3.4.1',
        sop_instance_uid: `1.2.3.4.1.${++serial}`,
        accession_number: ORDER.accession_number,
        attempts: 0,
        next_attempt_at: null,
        last_error: null,
        created_by: null,
        created_at: new Date().toISOString(),
        sent_at: status === CaptureStatus.SENT ? new Date().toISOString() : null,
    });
}

async function acceptAll(): Promise<void> {
    for (const id of CAPTURES) await accept(id);
}

const keys = () => reportFileKeys(ORDER.accession_number, SCREENING);
const reportRows = () =>
    captures.findRecent().then(rows => rows.filter(row => row.kind === 'REPORT'));
const logged = () =>
    JSON.stringify([logger.info, logger.warn, logger.error].map(mock => mock.mock.calls));

beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-report-test-'));
    database = new DataSource(buildDataSourceOptions(':memory:'));
    await database.initialize();
    await database.runMigrations();
    captures = new CaptureRepository(database);
    reports = new ScreeningReportRepository(database);
    screeningRepository = new ScreeningRepository(database);
    sources = {
        'capture-od-white': source('R', 'mature'),
        'capture-os-white': source('L', 'immature'),
        'capture-od-blue': source('R', null),
    };
    const clientId = (file: string) => path.basename(file, '.dcm');
    inspector.readReportSource.mockImplementation(async (file: string) => sources[clientId(file)]);
    inspector.extractScaledJpeg.mockImplementation(async (file: string) =>
        sources[clientId(file)].laterality === 'R' ? OD_JPEG : OS_JPEG,
    );
    builder.buildEncapsulatedPdf.mockImplementation(
        async (pdf: string, _tags: unknown, output: string) => {
            await fs.copyFile(pdf, output);
        },
    );
    syncWorker.tick.mockResolvedValue({ sent: 0, failed: 0 });
    build();
});

afterEach(async () => {
    jest.restoreAllMocks();
    await database.destroy();
    await fs.rm(root, { recursive: true, force: true });
});

// Moves the service's clock forward. Only Date.now is replaced; timestamps written to
// the database stay real.
function later(minutes: number): void {
    const real = Date.now.bind(Date);
    const base = jest.isMockFunction(Date.now) ? Date.now() : real();
    jest.spyOn(Date, 'now').mockReturnValue(base + minutes * 60_000);
}

describe('a report that arrives before its captures', () => {
    it('is stored, waits, and is built when the last capture is accepted', async () => {
        await register();
        const status = await submitted(SCREENING, sampleReport(), null);
        expect(status).toMatchObject({
            state: 'WAITING',
            reason: null,
            schema_version: 1,
            config_version: 1,
            level: 'prompt',
            rule_id: 'cataract',
            primary_eye: 'OD',
            filed_at: null,
            gateway_capture_id: null,
        });
        expect(JSON.parse((await storage.read(keys().result))!.toString())).toEqual(sampleReport());

        await accept('capture-od-white');
        await service.captureAccepted(SCREENING);
        await accept('capture-os-white');
        await service.captureAccepted(SCREENING);
        // Both photographs are here, but one declared capture is not: still waiting.
        expect((await service.statusFor(SCREENING))?.state).toBe('WAITING');
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();

        await accept('capture-od-blue');
        await service.captureAccepted(SCREENING);
        const built = await service.statusFor(SCREENING);
        expect(built?.state).toBe('PENDING');
        expect(built?.filed_at).toEqual(expect.any(String));

        const [row] = await reportRows();
        expect(row).toMatchObject({
            kind: 'REPORT',
            status: 'PENDING',
            screening_id: null,
            client_capture_id: null,
            dicom_path: keys().dicom,
            study_instance_uid: ORDER.study_instance_uid,
            accession_number: ORDER.accession_number,
            attempts: 0,
            sent_at: null,
            series_instance_uid: deriveUid(`series:${ORDER.study_instance_uid}:REPORT`, UID_ROOT),
            sop_instance_uid: deriveUid(`report:${SCREENING}`, UID_ROOT),
        });
        expect(built?.gateway_capture_id).toBe(row.id);
        // The stored result held the patient's name; it is gone once the PDF exists.
        expect(await storage.exists(keys().result)).toBe(false);
        expect(syncWorker.tick).toHaveBeenCalledTimes(1);
    });

    it('renders the PDF from the stored result and the two white-light photographs', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await acceptAll();
        await service.captureAccepted(SCREENING);

        const pdf = (await storage.read(keys().pdf))!;
        expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
        expect(pdfFlatText(pdf)).toContain(sampleReport().referral);
        expect(pdfFlatText(pdf)).toContain('SAMPLE PATIENT');
        expect(pdf.includes(OD_JPEG)).toBe(true);
        expect(pdf.includes(OS_JPEG)).toBe(true);
        expect(inspector.extractScaledJpeg.mock.calls).toEqual([
            [
                storage.absolutePath(`${ORDER.accession_number}/capture-od-white.dcm`),
                REPORT_PHOTO_LONG_EDGE,
            ],
            [
                storage.absolutePath(`${ORDER.accession_number}/capture-os-white.dcm`),
                REPORT_PHOTO_LONG_EDGE,
            ],
        ]);
        expect(REPORT_PHOTO_LONG_EDGE).toBe(1024);
        // Rendered once more from the same input, the bytes are the same.
        const again = await new ReportPdfRenderer().render(sampleReport(), {
            OD: OD_JPEG,
            OS: OS_JPEG,
        });
        expect(again.pdf.equals(pdf)).toBe(true);
    });

    it('wraps the PDF with the patient and study keys of the photographs', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await acceptAll();
        await service.captureAccepted(SCREENING);

        expect(builder.buildEncapsulatedPdf).toHaveBeenCalledTimes(1);
        const [pdfPath, tags, output] = builder.buildEncapsulatedPdf.mock.calls[0];
        expect(pdfPath).toBe(storage.absolutePath(keys().pdf));
        expect(output).toBe(storage.absolutePath(keys().dicom));
        expect(tags).toEqual({
            patientName: 'SAMPLE^PATIENT',
            patientId: 'SYNTHETIC-1',
            patientBirthDate: '19610315',
            patientSex: 'F',
            studyInstanceUid: ORDER.study_instance_uid,
            accessionNumber: ORDER.accession_number,
            studyId: ORDER.accession_number,
            studyDate: '20261201',
            studyTime: '093000',
            referringPhysician: 'SAMPLE^DOCTOR',
            studyDescription: 'Anterior segment imaging',
            seriesInstanceUid: deriveUid(`series:${ORDER.study_instance_uid}:REPORT`, UID_ROOT),
            sopInstanceUid: deriveUid(`report:${SCREENING}`, UID_ROOT),
            seriesNumber: 9,
            level: 'prompt',
            instanceNumber: 1,
        });
    });
});

describe('a report that arrives after its captures', () => {
    it('answers once the result is stored, and builds it straight after', async () => {
        await register();
        await acceptAll();
        // The answer does not wait for the PDF: the phone sends the photographs after it.
        const answer = await service.submit(SCREENING, sampleReport(), null);
        expect(answer.state).toBe('WAITING');
        await service.idle();
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
        expect(await reportRows()).toHaveLength(1);
        expect(await storage.exists(keys().pdf)).toBe(true);
    });

    it("does not make the answer wait behind another screening's build", async () => {
        await register();
        await acceptAll();
        let release!: () => void;
        const blocked = new Promise<void>(resolve => (release = resolve));
        const render = jest
            .spyOn(ReportPdfRenderer.prototype, 'render')
            .mockImplementationOnce(async function (this: ReportPdfRenderer, ...args) {
                await blocked;
                render.mockRestore();
                return this.render(...args);
            });
        void service.submit(SCREENING, sampleReport(), null);
        await new Promise(resolve => setImmediate(resolve));
        // The first build is stuck; a repeat of the PUT still answers.
        const answer = await Promise.race([
            service.submit(SCREENING, sampleReport(), null).then(s => s.state),
            new Promise(resolve => setTimeout(() => resolve('timed out'), 200)),
        ]);
        release();
        await service.idle();
        expect(answer).not.toBe('timed out');
    });

    it('does not queue an immediate send when send_immediately is off', async () => {
        build({ send_immediately: false });
        await register();
        await acceptAll();
        expect((await submitted(SCREENING, sampleReport(), null)).state).toBe('PENDING');
        expect(syncWorker.tick).not.toHaveBeenCalled();
    });

    it('answers a repeat of the same result with the current status and builds nothing again', async () => {
        await register();
        await acceptAll();
        const first = await submitted(SCREENING, sampleReport(), null);
        const reordered = Object.fromEntries(
            Object.entries(sampleReport()).reverse(),
        ) as unknown as ScreeningReport;
        expect(await submitted(SCREENING, reordered, null)).toEqual(first);
        expect(builder.buildEncapsulatedPdf).toHaveBeenCalledTimes(1);
        expect(await reportRows()).toHaveLength(1);
    });

    it('refuses a different result for the same screening and keeps the first', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        const other = {
            ...sampleReport(),
            referral: 'Routine follow-up; no referral needed',
            level: 'routine',
            rule_id: 'routine',
        };
        await expect(submitted(SCREENING, other, null)).rejects.toBeInstanceOf(ReportConflictError);
        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'PENDING',
            level: 'prompt',
            rule_id: 'cataract',
        });
        expect(await reportRows()).toHaveLength(1);
    });

    it('gives each further report in the study the next instance number', async () => {
        await register();
        await acceptAll();
        await captures.create({
            id: 'earlier-report',
            kind: 'REPORT',
            client_capture_id: null,
            screening_id: null,
            dicom_path: 'x.dcm',
            status: CaptureStatus.SENT,
            study_instance_uid: ORDER.study_instance_uid,
            series_instance_uid: deriveUid(`series:${ORDER.study_instance_uid}:REPORT`, UID_ROOT),
            sop_instance_uid: '1.2.3.9.1',
            accession_number: ORDER.accession_number,
            attempts: 1,
            next_attempt_at: null,
            last_error: null,
            created_by: null,
            created_at: new Date().toISOString(),
            sent_at: new Date().toISOString(),
        });
        await submitted(SCREENING, sampleReport(), null);
        expect(builder.buildEncapsulatedPdf.mock.calls[0][1].instanceNumber).toBe(2);
    });
});

describe('what the gateway refuses', () => {
    it('an unknown screening', async () => {
        await expect(submitted('no-such-screening', sampleReport(), null)).rejects.toBeInstanceOf(
            ReportScreeningNotFoundError,
        );
        expect(await reports.find('no-such-screening')).toBeNull();
    });

    it('a released screening', async () => {
        await register();
        await screenings.release(SCREENING, 'operator-1', 'PHONE_LOST');
        await expect(submitted(SCREENING, sampleReport(), null)).rejects.toBeInstanceOf(
            ReportConflictError,
        );
        expect(await reports.find(SCREENING)).toBeNull();
        expect(await storage.exists(keys().result)).toBe(false);
    });

    const rejections: Array<
        [string, string, () => void | Promise<void>, (report: ScreeningReport) => void]
    > = [
        [
            'a capture that is not declared in the screening',
            'capture_not_declared',
            () => undefined,
            report => {
                report.eyes.OD.capture_id = 'someone-elses-capture';
            },
        ],
        [
            'a photograph that is no longer on the gateway',
            'capture_file_missing',
            () => storage.remove(`${ORDER.accession_number}/capture-os-white.dcm`),
            () => undefined,
        ],
        [
            'a photograph of the other eye',
            'wrong_eye',
            () => {
                sources['capture-od-white'] = source('L', 'mature');
            },
            () => undefined,
        ],
        [
            'a photograph without an AI result (not white light)',
            'assessment_not_ready',
            () => undefined,
            report => {
                report.eyes.OD.capture_id = 'capture-od-blue';
            },
        ],
        [
            'an AI result that is not ready',
            'assessment_not_ready',
            () => {
                sources['capture-os-white'].assessment = {
                    schemaVersion: 1,
                    status: 'unavailable',
                    reason: 'eye_not_detected',
                    modelRevision: 'models-v1',
                    modelManifestSha256: 'a'.repeat(64),
                    assessedAt: '2026-12-01T09:30:00.000Z',
                };
            },
            () => undefined,
        ],
        [
            'a finding whose label differs from the AI result',
            'findings_mismatch',
            () => undefined,
            report => {
                report.eyes.OS.findings[2].label = 'mature';
            },
        ],
        [
            'a result for another patient',
            'patient_mismatch',
            () => undefined,
            report => {
                report.patient.id = 'ANOTHER-PATIENT';
            },
        ],
    ];

    it.each(rejections)('%s (%s)', async (_name, reason, arrange, change) => {
        await register();
        await acceptAll();
        await arrange();
        const report = sampleReport();
        change(report);

        const status = await submitted(SCREENING, report, null);

        expect(status).toMatchObject({
            state: 'REJECTED',
            reason,
            gateway_capture_id: null,
            filed_at: null,
        });
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
        expect(await reportRows()).toHaveLength(0);
        for (const key of Object.values(keys())) expect(await storage.exists(key)).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(`report rejected (${reason})`),
        );
        // Final: the sweep does not look at it again.
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('REJECTED');
    });

    it('a capture of another screening, even when its ID is declared nowhere here', async () => {
        await register();
        await acceptAll();
        await register('screening-2', ['other-od'], { ...ORDER, accession_number: 'SYNTH-0002' });
        await accept('other-od', CaptureStatus.PENDING, 'screening-2');
        sources['other-od'] = source('R', 'mature');
        const report = sampleReport();
        report.eyes.OD.capture_id = 'other-od';
        expect((await submitted(SCREENING, report, null)).reason).toBe('capture_not_declared');
    });
});

describe('when the report cannot be built on this box', () => {
    it('keeps the result, counts the attempt and succeeds on a later sweep', async () => {
        await register();
        await acceptAll();
        inspector.extractScaledJpeg.mockRejectedValueOnce(
            new Error('DICOM report photo scale failed: magick not found'),
        );

        const status = await submitted(SCREENING, sampleReport(), null);

        expect(status.state).toBe('WAITING');
        expect(await reports.find(SCREENING)).toMatchObject({
            render_attempts: 1,
            last_error: 'DICOM report photo scale failed: magick not found',
        });
        expect(await storage.exists(keys().result)).toBe(true);
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(
                `report build attempt 1 of ${MAX_RENDER_ATTEMPTS} failed; it is tried again in 5 minutes`,
            ),
        );

        // Not due yet: nothing is tried, whatever asks.
        await service.sweep();
        await service.captureAccepted(SCREENING);
        expect((await service.statusFor(SCREENING))?.state).toBe('WAITING');
        expect(inspector.extractScaledJpeg).toHaveBeenCalledTimes(1);

        later(5);
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
        expect(await reportRows()).toHaveLength(1);
    });

    it('waits longer after each failure, up to an hour, and covers about eight hours in all', async () => {
        await register();
        await acceptAll();
        builder.buildEncapsulatedPdf.mockRejectedValue(
            new Error('DICOM dcmencap failed: disk full'),
        );
        await submitted(SCREENING, sampleReport(), null);
        const waits: number[] = [];
        for (let attempt = 2; attempt <= MAX_RENDER_ATTEMPTS; attempt++) {
            let waited = 0;
            while (
                (await reports.find(SCREENING))?.render_attempts === attempt - 1 &&
                (await reports.find(SCREENING))?.state === 'WAITING'
            ) {
                later(5);
                waited += 5;
                await service.sweep();
            }
            waits.push(waited);
        }
        expect(waits.slice(0, 5)).toEqual([5, 10, 20, 40, 60]);
        expect(waits.every(wait => wait <= 60)).toBe(true);
        expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeGreaterThanOrEqual(7 * 60);
        expect((await service.statusFor(SCREENING))?.state).toBe('FAILED');
    });

    it('tries a waiting report at once after a restart', async () => {
        await register();
        await acceptAll();
        inspector.extractScaledJpeg.mockRejectedValueOnce(
            new Error('DICOM report photo scale failed: magick not found'),
        );
        await submitted(SCREENING, sampleReport(), null);
        build(); // a new process: the wait was only in memory, the attempt count is not
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
        expect((await reports.find(SCREENING))?.render_attempts).toBe(1);
    });

    it('gives up after the last attempt and leaves no patient data behind', async () => {
        await register();
        await acceptAll();
        builder.buildEncapsulatedPdf.mockRejectedValue(
            new Error('DICOM pdf2dcm failed: pdf2dcm not found'),
        );

        await submitted(SCREENING, sampleReport(), null);
        for (let attempt = 2; attempt <= MAX_RENDER_ATTEMPTS; attempt++) {
            later(60);
            await service.sweep();
        }

        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'FAILED',
            reason: 'render_failed',
            gateway_capture_id: null,
        });
        expect((await reports.find(SCREENING))?.render_attempts).toBe(MAX_RENDER_ATTEMPTS);
        for (const key of Object.values(keys())) expect(await storage.exists(key)).toBe(false);
        expect(await reportRows()).toHaveLength(0);
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(`could not be built after ${MAX_RENDER_ATTEMPTS} attempts`),
        );
        builder.buildEncapsulatedPdf.mockClear();
        await service.sweep();
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
    });

    it('asks for the result again when its file is lost, and takes it from the retry', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await storage.remove(keys().result); // a power cut between the row and the file
        await acceptAll();
        await service.captureAccepted(SCREENING);

        expect((await service.statusFor(SCREENING))?.state).toBe('WAITING');
        expect((await reports.find(SCREENING))?.last_error).toContain(
            'the phone must send the report again',
        );

        expect((await submitted(SCREENING, sampleReport(), null)).state).toBe('PENDING');
    });

    it('does not accept a stored result that is not the one the row was made from', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await storage.write(
            keys().result,
            JSON.stringify({ ...sampleReport(), referral: 'Changed on disk' }),
        );
        await acceptAll();
        await service.captureAccepted(SCREENING);
        expect((await service.statusFor(SCREENING))?.state).toBe('WAITING');
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
    });

    it('never lets a failure out of captureAccepted, screeningReleased or sweep', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        jest.spyOn(screeningRepository, 'find').mockRejectedValue(new Error('SQLITE_BUSY'));
        await expect(service.captureAccepted(SCREENING)).resolves.toBeUndefined();
        await expect(service.screeningReleased(SCREENING)).resolves.toBeUndefined();
        await expect(service.sweep()).resolves.toBeUndefined();
        await expect(service.captureAccepted(null)).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('SQLITE_BUSY'));
    });

    // The object is queued and on its way; only the last write to the report row failed.
    it('does not count or clean up a build whose object was already queued', async () => {
        await register();
        await acceptAll();
        const update = reports.update.bind(reports);
        jest.spyOn(reports, 'update').mockImplementationOnce(async () => {
            throw new Error('SQLITE_BUSY');
        });

        // The build runs after the answer; its failure is logged, not returned.
        await submitted(SCREENING, sampleReport(), null);

        expect(await reportRows()).toHaveLength(1);
        expect(await storage.exists(keys().dicom)).toBe(true);
        expect(await storage.exists(keys().pdf)).toBe(true);
        expect(await reports.find(SCREENING)).toMatchObject({
            state: 'WAITING',
            render_attempts: 0,
        });
        // The phone's retry of the same result, or the next sweep, adopts it.
        jest.spyOn(reports, 'update').mockImplementation(update);
        expect((await submitted(SCREENING, sampleReport(), null)).state).toBe('PENDING');
        expect(builder.buildEncapsulatedPdf).toHaveBeenCalledTimes(1);
    });

    it('removes what an interrupted write left behind', async () => {
        await register();
        await acceptAll();
        await storage.write(`${keys().result}.partial`, 'half a result with a name');
        await storage.write(`${keys().pdf}.partial`, 'half a PDF');
        await submitted(SCREENING, sampleReport(), null);
        const left = await fs.readdir(path.join(root, ORDER.accession_number));
        expect(left.filter(name => name.includes('.report.')).sort()).toEqual([
            `${SCREENING}.report.dcm`,
            `${SCREENING}.report.pdf`,
        ]);
    });
});

describe('a report that does not fit on one page', () => {
    it('is given up at once, not retried for hours', async () => {
        await register();
        await acceptAll();
        jest.spyOn(ReportPdfRenderer.prototype, 'render').mockRejectedValue(
            new ReportDoesNotFitError(),
        );
        expect(await submitted(SCREENING, sampleReport(), null)).toMatchObject({
            state: 'FAILED',
            reason: 'render_failed',
        });
        expect(await reports.find(SCREENING)).toMatchObject({ render_attempts: 1 });
        expect(await storage.exists(keys().result)).toBe(false);
    });
});

describe('recovery after a power cut', () => {
    it('removes a stored result that a finished report left behind, at the first sweep', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        // The power cut came after the row left WAITING and before the file went.
        await storage.write(keys().result, JSON.stringify(sampleReport()));
        build(); // the restart
        await service.sweep();
        expect(await storage.exists(keys().result)).toBe(false);
        expect(await storage.exists(keys().pdf)).toBe(true);
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
    });

    it('adopts a report object that was queued before the report row was updated', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        // Put the report row back to where it was just before the last write.
        const [row] = await reportRows();
        await reports.update(SCREENING, { state: 'WAITING', capture_id: null, filed_at: null });
        builder.buildEncapsulatedPdf.mockClear();

        await service.sweep();

        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'PENDING',
            gateway_capture_id: row.id,
        });
        expect(await reportRows()).toHaveLength(1);
    });

    it('builds a waiting report at the next sweep when the capture trigger was lost', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await acceptAll(); // no captureAccepted: the process died first
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
    });

    it('builds the same object again over a half-written one', async () => {
        await register();
        await acceptAll();
        await storage.write(keys().pdf, 'half a PDF');
        await storage.write(keys().dicom, 'half a DICOM file');
        await submitted(SCREENING, sampleReport(), null);
        expect((await storage.read(keys().pdf))!.subarray(0, 5).toString()).toBe('%PDF-');
        expect(await reportRows()).toHaveLength(1);
    });
});

describe('no vision fields mapped', () => {
    it('renders and keeps the PDF on the gateway, and sends nothing to the PACS', async () => {
        build({ mwl: { host: 'mwl.test', port: 104, called_ae: 'W', calling_ae: 'V' } });
        await register();
        await acceptAll();

        await service.submit(SCREENING, sampleReport(), null);
        await service.sweep(); // waits for a build that runs after the answer

        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'STORED',
            reason: null,
            gateway_capture_id: null,
        });
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
        expect(await reportRows()).toHaveLength(0);
        expect(await storage.exists(keys().pdf)).toBe(true);
    });
});

describe('report.send_to_pacs off', () => {
    it('keeps the newest kept PDFs and removes older ones, by the retention count', async () => {
        build({ report: { send_to_pacs: false }, retention_keep_count: 1 });
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        await service.sweep();
        expect(await storage.exists(keys().pdf)).toBe(true);

        // One newer kept report pushes this one past the count.
        build({ report: { send_to_pacs: false }, retention_keep_count: 1 });
        await register('a-newer-screening', ['capture-newer'], {
            ...ORDER,
            accession_number: 'SYNTH-0002',
            step_id: 'STEP-2',
        });
        await reports.insert({
            ...(await reports.find(SCREENING))!,
            screening_id: 'a-newer-screening',
            filed_at: '2999-01-01T00:00:00.000Z',
        });
        await service.sweep();
        expect(await storage.exists(keys().pdf)).toBe(false);
        expect((await service.statusFor(SCREENING))?.state).toBe('STORED');
    });

    it('renders and keeps the PDF, and sends nothing', async () => {
        build({ report: { send_to_pacs: false } });
        await register();
        await acceptAll();

        const status = await submitted(SCREENING, sampleReport(), null);

        expect(status).toMatchObject({ state: 'STORED', reason: null, gateway_capture_id: null });
        expect(status.filed_at).toEqual(expect.any(String));
        expect(builder.buildEncapsulatedPdf).not.toHaveBeenCalled();
        expect(await reportRows()).toHaveLength(0);
        expect(syncWorker.tick).not.toHaveBeenCalled();
        expect(await storage.exists(keys().pdf)).toBe(true);
        expect(await storage.exists(keys().dicom)).toBe(false);
        expect(await storage.exists(keys().result)).toBe(false);
        expect(await service.pdfPath(SCREENING)).toBe(storage.absolutePath(keys().pdf));
    });
});

describe('report.send_to_pacs turned off after reports were queued', () => {
    async function queued(): Promise<string> {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        return (await reportRows())[0].id;
    }

    it('takes a report the PACS refused out of the queue, keeps its PDF, and health recovers', async () => {
        const id = await queued();
        await captures.markAttemptFailed(id, 3, 'the PACS refused the SOP class', null);
        expect((await captures.countByStatus()).FAILED).toBe(1);

        build({ report: { send_to_pacs: false } }); // the restart after the config edit
        await service.sweep();

        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'STORED',
            reason: null,
            gateway_capture_id: null,
        });
        expect((await captures.findById(id))?.status).toBe('WITHDRAWN');
        expect((await captures.countByStatus()).FAILED).toBe(0);
        expect(await storage.exists(keys().dicom)).toBe(false);
        expect(await service.pdfPath(SCREENING)).toBe(storage.absolutePath(keys().pdf));
    });

    it('takes a report that is still waiting to be sent out of the queue', async () => {
        const id = await queued();
        build({ report: { send_to_pacs: false } });
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('STORED');
        // The row stays (G7), out of the queue.
        expect((await captures.findById(id))?.status).toBe('WITHDRAWN');
    });

    it('leaves a report that reached the PACS, one being sent, and every photograph alone', async () => {
        const id = await queued();
        await captures.markSent(id, new Date().toISOString());
        build({ report: { send_to_pacs: false } });
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('SENT');
        expect((await captures.findById(id))?.status).toBe('SENT');

        await database.query(`UPDATE capture SET status = 'SENDING' WHERE id = ?`, [id]);
        await service.sweep();
        expect((await captures.findById(id))?.status).toBe('SENDING');
        // The conditional update never matches a photograph, whatever its state.
        await captures.markAttemptFailed('gw-capture-od-blue', 3, 'refused', null);
        expect(await captures.withdrawUnsentReport('gw-capture-od-blue')).toBe(false);
        expect((await captures.findById('gw-capture-od-blue'))?.status).toBe('FAILED');
    });

    it('does nothing while the switch is on', async () => {
        const id = await queued();
        await captures.markAttemptFailed(id, 3, 'refused', null);
        await service.sweep();
        expect(await service.statusFor(SCREENING)).toMatchObject({
            state: 'FAILED',
            reason: 'delivery_failed',
        });
    });
});

describe('release', () => {
    it('cancels a report that is still waiting and removes its stored result', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await accept('capture-od-white');

        const released = await screenings.release(SCREENING, 'operator-1', 'PHONE_LOST');

        expect(released.report).toMatchObject({ state: 'CANCELLED', reason: null });
        expect(await storage.exists(keys().result)).toBe(false);
        // The same result again is answered with what happened, not stored again.
        expect((await submitted(SCREENING, sampleReport(), null)).state).toBe('CANCELLED');
        expect(await storage.exists(keys().result)).toBe(false);
    });

    it('cancels at the next sweep when the release could not tell the report service', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await screeningRepository.markReleased(
            SCREENING,
            new Date().toISOString(),
            'operator-1',
            'OTHER',
        );
        await service.sweep();
        expect((await service.statusFor(SCREENING))?.state).toBe('CANCELLED');
    });

    it('cancels the report of a screening the inactivity backstop releases', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        expect(await screenings.expire(new Date(Date.now() + 8 * 86_400_000))).toEqual([SCREENING]);
        expect((await service.statusFor(SCREENING))?.state).toBe('CANCELLED');
    });

    it('leaves a report that is already queued alone', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        await screenings.release(SCREENING, 'operator-1', 'RESHOOT');
        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
        expect(await storage.exists(keys().pdf)).toBe(true);
    });
});

describe('the screening and its report', () => {
    it('shows the report in the screening status, and null when there is none', async () => {
        await register();
        expect((await screenings.status(SCREENING)).report).toBeNull();
        await submitted(SCREENING, sampleReport(), null);
        expect((await screenings.status(SCREENING)).report).toMatchObject({ state: 'WAITING' });
        expect((await screenings.list())[0].report).toMatchObject({ state: 'WAITING' });
    });

    // COMPLETED is about the declared captures only.
    it('completes the screening when its captures are in the PACS, whatever the report does', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        for (const id of CAPTURES) await captures.markSent(`gw-${id}`, new Date().toISOString());

        const [row] = await reportRows();
        expect(await screenings.status(SCREENING)).toMatchObject({
            state: 'COMPLETED',
            report: { state: 'PENDING' },
        });

        await captures.markAttemptFailed(row.id, 3, 'the PACS refused the SOP class', null);
        expect(await screenings.status(SCREENING)).toMatchObject({
            state: 'COMPLETED',
            report: { state: 'FAILED', reason: 'delivery_failed' },
        });

        await captures.markSent(row.id, new Date().toISOString());
        expect(await screenings.status(SCREENING)).toMatchObject({
            state: 'COMPLETED',
            report: { state: 'SENT', reason: null },
        });
    });

    it('does not let a failed or waiting report hold a screening open or mark it for attention', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await accept('capture-od-white');
        await accept('capture-os-white');
        expect((await screenings.status(SCREENING)).state).toBe('UPLOAD_PENDING');
        await accept('capture-od-blue');
        expect((await screenings.status(SCREENING)).state).toBe('AWAITING_PACS');
    });

    it('accepts a report for a screening that is already completed', async () => {
        await register();
        for (const id of CAPTURES) await accept(id, CaptureStatus.SENT);
        expect((await screenings.status(SCREENING)).state).toBe('COMPLETED');
        expect((await submitted(SCREENING, sampleReport(), null)).state).toBe('PENDING');
    });
});

describe('the report PDF for the operator page', () => {
    it('is not there before the report is built', async () => {
        await register();
        await expect(service.pdfPath(SCREENING)).rejects.toBeInstanceOf(ReportPdfUnavailableError);
        await submitted(SCREENING, sampleReport(), null);
        await expect(service.pdfPath(SCREENING)).rejects.toThrow('The report is not built.');
        await expect(service.pdfPath('no-such-screening')).rejects.toBeInstanceOf(
            ReportPdfUnavailableError,
        );
    });

    it('is the rendered file, until retention removes it', async () => {
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        expect(await service.pdfPath(SCREENING)).toBe(storage.absolutePath(keys().pdf));
        await storage.remove(keys().pdf);
        await expect(service.pdfPath(SCREENING)).rejects.toThrow('no longer on disk');
    });
});

describe('photographs a waiting report needs', () => {
    function worker(): SyncWorker {
        const store = { store: jest.fn().mockResolvedValue(undefined) };
        return new SyncWorker(
            config,
            logger as never,
            captures,
            store as never,
            storage,
            retention,
        );
    }
    const photo = (id: string) => `${ORDER.accession_number}/${id}.dcm`;

    it('stay on disk under DELETE_ON_SENT until the report is built, then go', async () => {
        build({ retention: 'DELETE_ON_SENT' });
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await accept('capture-od-white');
        await accept('capture-os-white');

        expect(await worker().tick()).toEqual({ sent: 2, failed: 0 });
        // Sent and confirmed, but the report still has to print them.
        expect(await storage.exists(photo('capture-od-white'))).toBe(true);
        expect(await storage.exists(photo('capture-os-white'))).toBe(true);

        await accept('capture-od-blue');
        await service.captureAccepted(SCREENING);

        expect((await service.statusFor(SCREENING))?.state).toBe('PENDING');
        expect(await storage.exists(photo('capture-od-white'))).toBe(false);
        expect(await storage.exists(photo('capture-os-white'))).toBe(false);
        // Not sent yet, so not deleted: nothing is removed before the PACS confirms it.
        expect(await storage.exists(photo('capture-od-blue'))).toBe(true);
    });

    it('are deleted on send as usual when no report is waiting', async () => {
        build({ retention: 'DELETE_ON_SENT' });
        await register();
        await accept('capture-od-white');
        await worker().tick();
        expect(await storage.exists(photo('capture-od-white'))).toBe(false);
    });

    it('are released when the report is cancelled', async () => {
        build({ retention: 'DELETE_ON_SENT' });
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await accept('capture-od-white');
        await worker().tick();
        expect(await storage.exists(photo('capture-od-white'))).toBe(true);
        await screenings.release(SCREENING, 'operator-1', 'PHONE_LOST');
        expect(await storage.exists(photo('capture-od-white'))).toBe(false);
    });

    it('are skipped by the KEEP prune while the report waits', async () => {
        build({ retention: 'KEEP', retention_keep_count: 1 });
        await register();
        await submitted(SCREENING, sampleReport(), null);
        await accept('capture-od-white', CaptureStatus.SENT);
        await accept('capture-os-white', CaptureStatus.SENT);
        await captures.markSent('gw-capture-od-white', '2026-12-01T09:00:00.000Z');
        await captures.markSent('gw-capture-os-white', '2026-12-01T09:00:01.000Z');
        expect(await retention.prune('full')).toEqual({ removed: 0 });
        expect(await storage.exists(photo('capture-od-white'))).toBe(true);
        expect(await retention.isHeld((await captures.findByClientId('capture-od-white'))!)).toBe(
            true,
        );
        expect(await retention.isHeld((await captures.findByClientId('capture-os-white'))!)).toBe(
            true,
        );
    });

    it('removes a sent report together with its PDF', async () => {
        build({ retention: 'DELETE_ON_SENT' });
        await register();
        await acceptAll();
        await submitted(SCREENING, sampleReport(), null);
        expect(await storage.exists(keys().pdf)).toBe(true);
        await worker().tick();
        expect((await service.statusFor(SCREENING))?.state).toBe('SENT');
        expect(await storage.exists(keys().dicom)).toBe(false);
        expect(await storage.exists(keys().pdf)).toBe(false);
    });
});

describe('patient data', () => {
    it('never reaches the database or the log', async () => {
        await register();
        await submitted(SCREENING, sampleReport(), null);
        const waiting = JSON.stringify(await database.query('SELECT * FROM screening_report'));
        await acceptAll();
        await service.captureAccepted(SCREENING);
        // A rejection and a failure too.
        await register('screening-2', ['x-od', 'x-os'], {
            ...ORDER,
            accession_number: 'SYNTH-0002',
        });
        const other = sampleReport();
        other.eyes.OD.capture_id = 'x-od';
        other.eyes.OS.capture_id = 'not-declared';
        await accept('x-od', CaptureStatus.PENDING, 'screening-2');
        await accept('x-os', CaptureStatus.PENDING, 'screening-2');
        await submitted('screening-2', other, null);

        const everything =
            waiting +
            JSON.stringify([
                await database.query('SELECT * FROM screening_report'),
                await database.query('SELECT * FROM capture'),
                await database.query('SELECT * FROM screening'),
            ]) +
            logged();
        for (const secret of [
            'SAMPLE PATIENT',
            'SAMPLE^PATIENT',
            'SYNTHETIC-1',
            '19610315',
            'SAMPLE^DOCTOR',
            'Hand movements',
        ]) {
            expect(everything).not.toContain(secret);
        }
        expect(everything).toContain('capture-od-white'); // the search does see the rows
    });
});
