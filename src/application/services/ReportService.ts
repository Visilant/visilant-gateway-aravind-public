import { Inject, Service } from 'typedi';
import { v4 as uuidv4 } from 'uuid';
import type { GatewayConfig } from '../../config';
import {
    CaptureStatus,
    ScreeningEntity,
    ScreeningReportEntity,
} from '../../infrastructure/database';
import { CaptureRepository } from '../../infrastructure/database/repositories';
import { ScreeningRepository } from '../../infrastructure/database/repositories/ScreeningRepository';
import {
    ReportWithDelivery,
    ScreeningReportRepository,
} from '../../infrastructure/database/repositories/ScreeningReportRepository';
import {
    DicomBuilder,
    DicomInspector,
    REPORT_SERIES_NUMBER,
    deriveUid,
    type ReportSource,
} from '../../infrastructure/dicom';
import type { Logger } from '../../infrastructure/logger';
import {
    ReportDoesNotFitError,
    ReportPdfRenderer,
} from '../../infrastructure/report/ReportPdfRenderer';
import { LocalDiskStorage } from '../../infrastructure/storage';
import {
    EYE_LATERALITY,
    REPORT_EYES,
    reportContentHash,
    toPlainReport,
    type ReportEye,
    type ReportRejectReason,
    type ScreeningReport,
} from '../../domain/report';
import { mappedVisionFields } from '../../domain/vision';
import { CONFIG, LOGGER } from '../../tokens';
import { RetentionService } from './RetentionService';
import { reportFileKeys } from './storageKeys';
import { SyncWorker } from './SyncWorker';

// Domain errors. The screening controller maps them to HTTP status codes.
export class ReportScreeningNotFoundError extends Error {} // 404
export class ReportConflictError extends Error {} // 409
export class ReportPdfUnavailableError extends Error {} // 404

// What a phone and the operator page see. PENDING, SENDING, SENT and FAILED are the
// delivery states of the report's queue row, with the same meaning as for a photograph.
export type ReportDeliveryState =
    'WAITING' | 'PENDING' | 'SENDING' | 'SENT' | 'STORED' | 'FAILED' | 'REJECTED' | 'CANCELLED';

export interface ReportStatus {
    state: ReportDeliveryState;
    // A reject reason, 'render_failed' or 'delivery_failed'; null otherwise.
    reason: string | null;
    schema_version: number;
    config_version: number;
    level: string;
    rule_id: string;
    primary_eye: string;
    received_at: string;
    filed_at: string | null;
    gateway_capture_id: string | null;
}

// The long edge of each photograph in the PDF, in pixels.
export const REPORT_PHOTO_LONG_EDGE = 1024;
// A build that fails for a reason on this box (a missing tool, a full disk) is tried
// again this many times in all, with a wait that doubles from five minutes to an hour:
// about eight hours, the same order as the image queue gives a PACS outage. The phone
// drops its copy of the result once the gateway has it, so giving up loses the report.
export const MAX_RENDER_ATTEMPTS = 12;
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_CAP_MS = 60 * 60_000;

const RELEASED_MESSAGE = 'This screening was released at the gateway. Its report was not filed.';
const DIFFERENT_MESSAGE =
    'A different report is already filed for this screening. The gateway keeps the first one.';

// The gateway checked the report against the photographs it holds and refuses it.
class ReportRejected extends Error {
    constructor(readonly reason: ReportRejectReason) {
        super(reason);
    }
}

// Receives the screening report result from the phone, and turns it into a PDF in the
// PACS once the screening's photographs are all on the gateway.
//
// The phone decides the referral; the gateway prints exactly what it was sent. It checks
// only what it holds itself: that the two photographs named by the report belong to this
// screening, are the right eyes, carry a ready AI result with the same labels, and are
// of the same patient.
//
// Nothing here may fail or delay a photograph. Every entry point other than submit()
// catches its own errors.
@Service()
export class ReportService {
    // One report operation at a time. The gateway is a single process, a build runs two
    // image conversions and a PDF render, and the box is small.
    private chain: Promise<unknown> = Promise.resolve();
    // Storing a result that has just arrived has its own queue, so a phone's PUT never
    // waits behind a PDF build. It only inserts a row or rewrites a lost result file;
    // a build reads the file and treats a missing one as a failed attempt.
    private accepting: Promise<unknown> = Promise.resolve();
    // When a report whose build failed may be tried again. Only in memory on purpose:
    // after a restart every waiting report is tried at once, which is what is wanted
    // when somebody has just repaired the box. The attempt count is in the database.
    private readonly retryAfter = new Map<string, number>();
    // The first sweep after start-up also clears what a power cut left on the disk.
    private recovered = false;

    constructor(
        @Inject(CONFIG) private readonly config: GatewayConfig,
        @Inject(LOGGER) private readonly logger: Logger,
        private readonly reports: ScreeningReportRepository,
        private readonly screenings: ScreeningRepository,
        private readonly captures: CaptureRepository,
        private readonly storage: LocalDiskStorage,
        private readonly inspector: DicomInspector,
        private readonly dicomBuilder: DicomBuilder,
        private readonly renderer: ReportPdfRenderer,
        private readonly retention: RetentionService,
        private readonly syncWorker: SyncWorker,
    ) {}

    // PUT /screenings/:id/report. Stores the result and answers at once; the build starts
    // in the background when the screening's captures are already here. The phone uploads
    // this screening's photographs after the answer, so it must not wait for a PDF build
    // queued behind other screenings' reports. Repeating the same result returns the
    // current status and changes nothing.
    async submit(
        screeningId: string,
        input: ScreeningReport,
        by: string | null,
    ): Promise<ReportStatus> {
        const run = this.accepting.then(() => this.accept(screeningId, toPlainReport(input), by));
        this.accepting = run.catch(() => undefined);
        await run;
        const status = (await this.statusFor(screeningId))!;
        void this.attempt(screeningId).catch((err: unknown) => {
            this.logger.error(
                `screening ${screeningId}: report build failed; the next sweep tries again: ${message(err)}`,
            );
        });
        return status;
    }

    // Resolves when every report operation queued so far has finished. For tests and an
    // orderly shutdown.
    async idle(): Promise<void> {
        await this.accepting;
        await this.serial(async () => undefined);
    }

    private async accept(
        screeningId: string,
        report: ScreeningReport,
        by: string | null,
    ): Promise<void> {
        const manifest = await this.screenings.find(screeningId);
        if (!manifest) throw new ReportScreeningNotFoundError('Screening not found.');
        const hash = reportContentHash(report);
        const keys = reportFileKeys(manifest.accession_number, screeningId);
        const existing = await this.reports.find(screeningId);
        if (existing) {
            if (existing.content_sha256 !== hash) throw new ReportConflictError(DIFFERENT_MESSAGE);
            // A power cut between the row and the file leaves a waiting report with no
            // result on disk. The phone's retry, which this is, puts it back.
            if (existing.state === 'WAITING' && !(await this.storage.exists(keys.result))) {
                await this.storage.write(keys.result, JSON.stringify(report));
                this.retryAfter.delete(screeningId);
            }
            return;
        }
        if (manifest.released_at) throw new ReportConflictError(RELEASED_MESSAGE);
        // Row first, file second: a file without a row would be patient data on disk that
        // nothing ever removes.
        await this.reports.insert({
            screening_id: screeningId,
            state: 'WAITING',
            reason: null,
            content_sha256: hash,
            schema_version: report.schema_version,
            config_version: report.config_version,
            generated_at: report.generated_at,
            primary_eye: report.primary_eye,
            level: report.level,
            rule_id: report.rule_id,
            od_capture_id: report.eyes.OD.capture_id,
            os_capture_id: report.eyes.OS.capture_id,
            render_attempts: 0,
            last_error: null,
            capture_id: null,
            received_at: new Date().toISOString(),
            received_by: by,
            filed_at: null,
        });
        await this.storage.write(keys.result, JSON.stringify(report));
        this.logger.info(
            `screening ${screeningId}: report result received (config version ${report.config_version}, ${report.level}/${report.rule_id})`,
        );
    }

    // A capture of this screening was accepted: build the report if it was waiting for it.
    async captureAccepted(screeningId: string | null): Promise<void> {
        if (!screeningId) return;
        try {
            if ((await this.reports.find(screeningId))?.state === 'WAITING')
                await this.attempt(screeningId);
        } catch (err) {
            this.logger.error(
                `screening ${screeningId}: could not check its waiting report; the next sweep tries again: ${message(err)}`,
            );
        }
    }

    // The screening was released: a report that is not built yet never will be.
    async screeningReleased(screeningId: string): Promise<void> {
        try {
            await this.attempt(screeningId);
        } catch (err) {
            this.logger.error(
                `screening ${screeningId}: could not cancel its waiting report; the next sweep tries again: ${message(err)}`,
            );
        }
    }

    // Start-up and timer recovery: every waiting report is looked at again. This is what
    // finishes a report after a power cut, cancels one whose screening was released, and
    // retries a build that failed.
    async sweep(): Promise<void> {
        if (!this.config.report.send_to_pacs) {
            await this.serial(() => this.withdrawUnsent()).catch((err: unknown) => {
                this.logger.error(
                    `could not take unsent reports out of the queue (report.send_to_pacs is off); it is tried again later: ${message(err)}`,
                );
            });
        }
        if (!this.recovered) {
            await this.serial(() => this.removeLeftovers()).then(
                () => (this.recovered = true),
                (err: unknown) => {
                    this.logger.error(
                        `could not clear leftover report files; the next sweep tries again: ${message(err)}`,
                    );
                },
            );
        }
        for (const report of await this.reports.findWaiting()) {
            await this.attempt(report.screening_id).catch((err: unknown) => {
                this.logger.error(
                    `screening ${report.screening_id}: report sweep failed; it is tried again later: ${message(err)}`,
                );
            });
        }
        await this.serial(() => this.pruneStored()).catch((err: unknown) => {
            this.logger.error(
                `could not apply retention to reports kept on the gateway; the next sweep tries again: ${message(err)}`,
            );
        });
    }

    // A power cut between a report leaving WAITING and finish() removing its working
    // files leaves the stored result, which names the patient, on the disk for good.
    // Only a WAITING report needs its result, so every other report's goes.
    private async removeLeftovers(): Promise<void> {
        for (const report of await this.reports.findFinished()) {
            const manifest = await this.screenings.find(report.screening_id);
            if (!manifest) continue;
            const keys = reportFileKeys(manifest.accession_number, report.screening_id);
            for (const key of [keys.result, `${keys.result}.partial`, `${keys.pdf}.partial`]) {
                if (!(await this.storage.exists(key))) continue;
                await this.storage.remove(key);
                this.logger.info(
                    `screening ${report.screening_id}: removed a report working file left by an interrupted run`,
                );
            }
        }
    }

    // A PDF kept on the gateway (report.send_to_pacs off, or a report not sent) holds
    // patient data and no archive copy. Keep the newest retention_keep_count of them, the
    // same number as sent photographs, and remove the older files. Rows stay.
    private async pruneStored(): Promise<void> {
        const stored = await this.reports.findStored();
        let removed = 0;
        for (const report of stored.slice(this.config.retention_keep_count)) {
            const manifest = await this.screenings.find(report.screening_id);
            if (!manifest) continue;
            const key = reportFileKeys(manifest.accession_number, report.screening_id).pdf;
            if (!(await this.storage.exists(key))) continue;
            await this.storage.remove(key);
            removed++;
        }
        if (removed) {
            this.logger.info(
                `retention: removed ${removed} report PDF(s) kept on the gateway beyond the newest ${this.config.retention_keep_count}`,
            );
        }
    }

    async statusFor(screeningId: string): Promise<ReportStatus | null> {
        return (await this.statusesFor([screeningId])).get(screeningId) ?? null;
    }

    async statusesFor(screeningIds: string[]): Promise<Map<string, ReportStatus>> {
        if (!screeningIds.length) return new Map();
        return new Map(
            (await this.reports.findWithDelivery(screeningIds)).map(row => [
                row.screening_id,
                toStatus(row),
            ]),
        );
    }

    // The rendered PDF, for the operator page. Patient data: the caller sets no-store.
    async pdfPath(screeningId: string): Promise<string> {
        const manifest = await this.screenings.find(screeningId);
        const report = manifest ? await this.reports.find(screeningId) : null;
        if (!manifest || !report)
            throw new ReportPdfUnavailableError('This screening has no report.');
        const key = reportFileKeys(manifest.accession_number, screeningId).pdf;
        if (report.state !== 'FILED' || !(await this.storage.exists(key))) {
            throw new ReportPdfUnavailableError(
                report.state === 'FILED'
                    ? 'The report file is no longer on disk.'
                    : 'The report is not built.',
            );
        }
        return this.storage.absolutePath(key);
    }

    // report.send_to_pacs is off, so a report that is still queued, or parked as FAILED,
    // will not be sent. Mark its queue row WITHDRAWN and keep its PDF: it stops retrying
    // against a PACS that refuses it, and stops counting as a failed capture in /health.
    // The row itself stays (G7). A row that is being sent or was sent is left alone.
    private async withdrawUnsent(): Promise<void> {
        for (const report of await this.reports.findQueued()) {
            const capture = await this.captures.findById(report.capture_id!);
            if (capture) {
                // Conditional on the row still being unsent: the worker may have claimed it.
                if (!(await this.captures.withdrawUnsentReport(capture.id))) continue;
                await this.storage.remove(capture.dicom_path).catch((err: unknown) => {
                    this.logger.error(
                        `screening ${report.screening_id}: could not remove the withdrawn report's DICOM file: ${message(err)}`,
                    );
                });
            }
            await this.reports.update(report.screening_id, { capture_id: null });
            this.logger.info(
                `screening ${report.screening_id}: report.send_to_pacs is off; its report was taken out of the queue and is kept on the gateway`,
            );
        }
    }

    private serial<T>(work: () => Promise<T>): Promise<T> {
        const run = this.chain.then(work, work);
        this.chain = run.catch(() => undefined);
        return run;
    }

    private attempt(screeningId: string): Promise<void> {
        return this.serial(() => this.advance(screeningId));
    }

    // Moves one waiting report as far as it can go now.
    private async advance(screeningId: string): Promise<void> {
        const report = await this.reports.find(screeningId);
        if (!report || report.state !== 'WAITING') return;
        const manifest = await this.screenings.find(screeningId);
        if (!manifest) return;

        // A power cut after the queue row was written and before the report row was
        // updated: the object exists and is already on its way. Do not build it twice.
        const queued = await this.captures.findBySopInstanceUid(this.sopInstanceUid(screeningId));
        if (queued) {
            await this.finish(report, manifest, {
                state: 'FILED',
                capture_id: queued.id,
                filed_at: queued.created_at,
                reason: null,
                last_error: null,
            });
            return;
        }
        if (manifest.released_at) {
            await this.finish(report, manifest, { state: 'CANCELLED', reason: null }, true);
            this.logger.info(
                `screening ${screeningId}: released before its report was built; the report is cancelled`,
            );
            return;
        }
        const declared = JSON.parse(manifest.capture_ids) as string[];
        const accepted = new Set(
            (await this.screenings.capturesOf([screeningId])).map(
                capture => capture.client_capture_id,
            ),
        );
        if (!declared.every(id => accepted.has(id))) return; // captures still to arrive
        if (Date.now() < (this.retryAfter.get(screeningId) ?? 0)) return; // a failed build, not due yet

        try {
            await this.build(report, manifest, declared);
        } catch (err) {
            if (err instanceof ReportRejected) {
                await this.finish(
                    report,
                    manifest,
                    { state: 'REJECTED', reason: err.reason },
                    true,
                );
                this.logger.warn(
                    `screening ${screeningId}: report rejected (${err.reason}); no PDF is filed. See docs/report.md for the reasons.`,
                );
                return;
            }
            // The object was queued and only the last write failed: it is on its way.
            // Nothing here may be counted as a failed build or removed; the next look
            // at this report adopts the queued object.
            if (await this.captures.findBySopInstanceUid(this.sopInstanceUid(screeningId)))
                throw err;
            const attempts = report.render_attempts + 1;
            // The same strings never fit later, so this is final at once, not in eight hours.
            const final = err instanceof ReportDoesNotFitError;
            if (final || attempts >= MAX_RENDER_ATTEMPTS) {
                await this.finish(
                    report,
                    manifest,
                    {
                        state: 'FAILED',
                        reason: 'render_failed',
                        render_attempts: attempts,
                        last_error: message(err),
                    },
                    true,
                );
                this.logger.error(
                    final
                        ? `screening ${screeningId}: the report is given up: ${message(err)}. Shorten the wording in the app's report config.`
                        : `screening ${screeningId}: the report could not be built after ${attempts} attempts and is given up: ${message(err)}`,
                );
                return;
            }
            const wait = Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_CAP_MS);
            this.retryAfter.set(screeningId, Date.now() + wait);
            await this.reports.update(screeningId, {
                render_attempts: attempts,
                last_error: message(err),
            });
            this.logger.error(
                `screening ${screeningId}: report build attempt ${attempts} of ${MAX_RENDER_ATTEMPTS} failed; it is tried again in ${Math.round(wait / 60_000)} minutes: ${message(err)}`,
            );
        }
    }

    // Checks the result against the photographs, renders the PDF, wraps and queues it.
    private async build(
        report: ScreeningReportEntity,
        manifest: ScreeningEntity,
        declared: string[],
    ): Promise<void> {
        const screeningId = manifest.id;
        const keys = reportFileKeys(manifest.accession_number, screeningId);
        const result = await this.readResult(keys.result, report.content_sha256);

        const sources = {} as Record<ReportEye, ReportSource>;
        const files = {} as Record<ReportEye, string>;
        for (const eye of REPORT_EYES) {
            const captureId = result.eyes[eye].capture_id;
            const capture = declared.includes(captureId)
                ? await this.captures.findByClientId(captureId)
                : null;
            if (!capture || capture.screening_id !== screeningId)
                throw new ReportRejected('capture_not_declared');
            if (!(await this.storage.exists(capture.dicom_path)))
                throw new ReportRejected('capture_file_missing');
            files[eye] = this.storage.absolutePath(capture.dicom_path);
            const source = (sources[eye] = await this.inspector.readReportSource(files[eye]));
            if (source.laterality !== EYE_LATERALITY[eye]) throw new ReportRejected('wrong_eye');
            // An AI result is stored only with a white-light photograph (DicomBuilder), so
            // a ready result here also means the photograph is white light.
            const assessment = source.assessment;
            if (assessment?.status !== 'ready') throw new ReportRejected('assessment_not_ready');
            for (const finding of result.eyes[eye].findings) {
                if (assessment[finding.module]?.label !== finding.label)
                    throw new ReportRejected('findings_mismatch');
            }
            if (source.patientId !== result.patient.id)
                throw new ReportRejected('patient_mismatch');
        }

        const photos = {} as Record<ReportEye, Buffer>;
        for (const eye of REPORT_EYES)
            photos[eye] = await this.inspector.extractScaledJpeg(
                files[eye],
                REPORT_PHOTO_LONG_EDGE,
            );
        const rendered = await this.renderer.render(result, photos);
        if (rendered.unprintable > 0) {
            this.logger.warn(
                `screening ${screeningId}: ${rendered.unprintable} character(s) are not in the report font and print as a placeholder`,
            );
        }
        const pdfPath = await this.storage.write(keys.pdf, rendered.pdf);
        const now = new Date().toISOString();

        // Without VA and BCVA the rules that read vision never fire, and a Routine report
        // filed in the PACS would read as a full assessment. Until the site maps its vision
        // fields (mwl.vision, docs/worklist.md#vision-fields), the PDF stays on the gateway.
        const visionMapped = mappedVisionFields(this.config.mwl.vision).length > 0;
        if (!this.config.report.send_to_pacs || !visionMapped) {
            await this.finish(report, manifest, {
                state: 'FILED',
                capture_id: null,
                filed_at: now,
                reason: null,
                last_error: null,
            });
            this.logger.info(
                `screening ${screeningId}: report rendered and kept on the gateway (${
                    this.config.report.send_to_pacs
                        ? 'no vision fields are mapped in the worklist settings'
                        : 'report.send_to_pacs is off'
                })`,
            );
            return;
        }

        // Same patient and study keys as the photographs, read back from one of them, so
        // the PACS files the report in the study the images are in.
        const study = sources.OD;
        const studyInstanceUid = study.studyInstanceUid ?? manifest.study_instance_uid;
        const seriesInstanceUid = deriveUid(
            `series:${studyInstanceUid}:REPORT`,
            this.config.study_uid_root,
        );
        const sopInstanceUid = this.sopInstanceUid(screeningId);
        await this.dicomBuilder.buildEncapsulatedPdf(
            pdfPath,
            {
                patientName: study.patientName ?? undefined,
                patientId: study.patientId ?? undefined,
                patientBirthDate: study.patientBirthDate ?? undefined,
                patientSex: study.patientSex ?? undefined,
                studyInstanceUid,
                seriesInstanceUid,
                sopInstanceUid,
                accessionNumber: study.accessionNumber ?? manifest.accession_number,
                studyId: study.studyId ?? undefined,
                studyDate: study.studyDate ?? undefined,
                studyTime: study.studyTime ?? undefined,
                referringPhysician: study.referringPhysician ?? undefined,
                studyDescription: study.studyDescription ?? undefined,
                seriesNumber: REPORT_SERIES_NUMBER,
                level: result.level,
                instanceNumber: (await this.captures.countInSeries(seriesInstanceUid)) + 1,
            },
            await this.storage.ensureDirectory(keys.dicom),
        );

        const captureId = uuidv4();
        await this.captures.create({
            id: captureId,
            kind: 'REPORT',
            screening_id: null,
            client_capture_id: null,
            diagnostic_run_id: null,
            diagnostic_operation_id: null,
            enqueued_at: now,
            dicom_path: keys.dicom,
            status: CaptureStatus.PENDING,
            study_instance_uid: studyInstanceUid,
            series_instance_uid: seriesInstanceUid,
            sop_instance_uid: sopInstanceUid,
            accession_number: manifest.accession_number,
            attempts: 0,
            next_attempt_at: null,
            last_error: null,
            // The gateway made this object. Who sent the result is on the report row.
            created_by: null,
            created_at: now,
            sent_at: null,
        });
        await this.finish(report, manifest, {
            state: 'FILED',
            capture_id: captureId,
            filed_at: now,
            reason: null,
            last_error: null,
        });
        this.logger.info(
            `screening ${screeningId}: report rendered and queued for the PACS as capture ${captureId}`,
        );

        if (this.config.send_immediately) {
            void this.syncWorker.tick().catch((err: unknown) => {
                this.logger.error(
                    `immediate send failed for report ${captureId}, leaving it queued: ${message(err)}`,
                );
            });
        }
    }

    // The result as stored at submit. A file that is missing, cut short or not the one
    // this row was made from is a failed attempt, not a rejection: the phone's retry of
    // the same result writes it again.
    private async readResult(key: string, expectedHash: string): Promise<ScreeningReport> {
        const bytes = await this.storage.read(key);
        let result: ScreeningReport | null = null;
        try {
            result = bytes ? (JSON.parse(bytes.toString('utf8')) as ScreeningReport) : null;
        } catch {
            result = null;
        }
        if (!result || reportContentHash(result) !== expectedHash) {
            throw new Error(
                'the report result is missing from the gateway disk; the phone must send the report again',
            );
        }
        return result;
    }

    // Leaves WAITING. The stored result holds the patient's name and is not needed again,
    // so it goes; with `discard` the half-built PDF and DICOM file go too. The photographs
    // held for this report are handed back to the retention setting.
    private async finish(
        report: ScreeningReportEntity,
        manifest: ScreeningEntity,
        changes: Partial<ScreeningReportEntity>,
        discard = false,
    ): Promise<void> {
        await this.reports.update(report.screening_id, changes);
        this.retryAfter.delete(report.screening_id);
        const keys = reportFileKeys(manifest.accession_number, report.screening_id);
        // The ".partial" names are what a write interrupted by a power cut leaves behind.
        const working = [keys.result, `${keys.result}.partial`, `${keys.pdf}.partial`];
        for (const key of discard ? [...working, keys.pdf, keys.dicom] : working) {
            await this.storage.remove(key).catch((err: unknown) => {
                this.logger.error(
                    `screening ${report.screening_id}: could not remove a report working file: ${message(err)}`,
                );
            });
        }
        await this.retention
            .releaseHeld([report.od_capture_id, report.os_capture_id])
            .catch((err: unknown) => {
                this.logger.error(
                    `screening ${report.screening_id}: could not apply retention to the report's photographs: ${message(err)}`,
                );
            });
    }

    // One report object per screening, with the same UID on every build.
    private sopInstanceUid(screeningId: string): string {
        return deriveUid(`report:${screeningId}`, this.config.study_uid_root);
    }
}

function toStatus(row: ReportWithDelivery): ReportStatus {
    const filed = row.state === 'FILED';
    const state: ReportDeliveryState = filed
        ? row.capture_id
            ? ((row.delivery_status ?? 'PENDING') as ReportDeliveryState)
            : 'STORED'
        : (row.state as ReportDeliveryState);
    return {
        state,
        reason: filed ? (state === 'FAILED' ? 'delivery_failed' : null) : row.reason,
        schema_version: row.schema_version,
        config_version: row.config_version,
        level: row.level,
        rule_id: row.rule_id,
        primary_eye: row.primary_eye,
        received_at: row.received_at,
        filed_at: row.filed_at,
        gateway_capture_id: row.capture_id,
    };
}

function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
