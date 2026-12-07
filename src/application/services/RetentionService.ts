// Deletes old SENT DICOM files to bound disk use. SyncWorker calls it after each send; src/index.ts
// calls it once at boot.
import { Inject, Service } from 'typedi';
import type { GatewayConfig } from '../../config';
import { CaptureStatus, type CaptureEntity } from '../../infrastructure/database';
import { CaptureRepository } from '../../infrastructure/database/repositories';
import { ScreeningReportRepository } from '../../infrastructure/database/repositories/ScreeningReportRepository';
import type { Logger } from '../../infrastructure/logger';
import { LocalDiskStorage } from '../../infrastructure/storage';
import { CONFIG, LOGGER } from '../../tokens';
import { reportPdfKeyOf } from './storageKeys';

const PAGE = 200;

// Keeps disk use bounded under retention KEEP: the files of the newest
// retention_keep_count SENT captures stay, older sent files go. Rows are never touched —
// SENT rows are the audit trail (see Capture.entity.ts).
//
// One exception under both retention settings: a photograph that a screening report
// still to be built needs is held, because the report prints it. The hold ends when the
// report is built or given up (ReportService calls releaseHeld).
@Service()
export class RetentionService {
    constructor(
        @Inject(CONFIG) private readonly config: GatewayConfig,
        @Inject(LOGGER) private readonly logger: Logger,
        private readonly captureRepository: CaptureRepository,
        private readonly storage: LocalDiskStorage,
        private readonly reports: ScreeningReportRepository,
    ) {}

    // Declared capture IDs whose files must stay for a waiting report.
    private async held(): Promise<Set<string>> {
        return new Set(await this.reports.waitingCaptureIds());
    }

    async isHeld(capture: CaptureEntity): Promise<boolean> {
        return (
            capture.client_capture_id !== null && (await this.held()).has(capture.client_capture_id)
        );
    }

    // Removes a capture's local files. A report has two: the DICOM object and the PDF.
    async removeFiles(capture: CaptureEntity): Promise<void> {
        await this.storage.remove(capture.dicom_path);
        if (capture.kind === 'REPORT')
            await this.storage.remove(reportPdfKeyOf(capture.dicom_path));
    }

    // A report no longer needs these photographs. Applies the retention setting to them
    // now: under DELETE_ON_SENT a held file that the PACS has confirmed goes at once.
    async releaseHeld(clientCaptureIds: string[]): Promise<void> {
        if (this.config.retention === 'KEEP') {
            await this.prune('incremental');
            return;
        }
        for (const clientId of clientCaptureIds) {
            const capture = await this.captureRepository.findByClientId(clientId);
            if (capture?.status === CaptureStatus.SENT && capture.sent_at !== null)
                await this.removeFiles(capture);
        }
    }

    // 'incremental' looks at one page past the window (after each send). 'full' walks
    // every row past it (at boot), so a box that ran with unbounded KEEP before this
    // release is brought down to the window on its first start.
    async prune(scope: 'incremental' | 'full'): Promise<{ removed: number }> {
        if (this.config.retention !== 'KEEP') return { removed: 0 };

        const held = await this.held();
        let removed = 0;
        let offset = this.config.retention_keep_count;
        for (;;) {
            const rows = await this.captureRepository.findSentBeyond(offset, PAGE);
            for (const row of rows) {
                if (row.client_capture_id !== null && held.has(row.client_capture_id)) continue;
                if (!(await this.storage.exists(row.dicom_path))) continue;
                try {
                    await this.removeFiles(row);
                    removed++;
                } catch (err) {
                    // A path under storage_root, never patient data.
                    this.logger.error(
                        `retention: could not remove the file of capture ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
            }
            if (scope === 'incremental' || rows.length < PAGE) break;
            offset += PAGE;
        }

        if (removed > 0) {
            this.logger.info(
                `retention: removed ${removed} sent file(s) beyond the last ${this.config.retention_keep_count}`,
            );
        }
        return { removed };
    }
}
