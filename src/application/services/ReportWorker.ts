import { Inject, Service } from 'typedi';
import type { Logger } from '../../infrastructure/logger';
import { LOGGER } from '../../tokens';
import { ReportService } from './ReportService';

// A report is normally built the moment its last capture or its result arrives. The
// sweep is the recovery path, so it does not need to be frequent.
const INTERVAL_MS = 5 * 60_000;

// Runs the screening report sweep on a timer. The rules live in ReportService.sweep;
// this class only decides when it runs.
@Service()
export class ReportWorker {
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        @Inject(LOGGER) private readonly logger: Logger,
        private readonly reports: ReportService,
    ) {}

    // Once now, so a report interrupted by a power cut is finished at boot, then every
    // five minutes.
    start(): void {
        void this.run();
        this.timer = setInterval(() => {
            void this.run();
        }, INTERVAL_MS);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    private async run(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.reports.sweep();
        } catch (err) {
            this.logger.error(
                `screening report sweep failed, will retry in five minutes: ${err instanceof Error ? err.message : String(err)}`,
            );
        } finally {
            this.running = false;
        }
    }
}
