import { Inject, Service } from 'typedi';
import { DataSource, In, IsNull, Not } from 'typeorm';
import { DATABASE } from '../../../tokens';
import { ScreeningReportEntity } from '../entities';

const CHUNK = 500;

// A report with the delivery status of the capture row that carries it, when it has one.
export type ReportWithDelivery = ScreeningReportEntity & { delivery_status: string | null };

// Data access for screening reports. The rules live in ReportService.
@Service()
export class ScreeningReportRepository {
    constructor(@Inject(DATABASE) private readonly database: DataSource) {}

    private get repo() {
        return this.database.getRepository(ScreeningReportEntity);
    }

    find(screeningId: string): Promise<ScreeningReportEntity | null> {
        return this.repo.findOneBy({ screening_id: screeningId });
    }

    async insert(row: Partial<ScreeningReportEntity>): Promise<void> {
        await this.repo.insert(row);
    }

    async update(screeningId: string, changes: Partial<ScreeningReportEntity>): Promise<void> {
        await this.repo.update({ screening_id: screeningId }, changes);
    }

    findWaiting(): Promise<ScreeningReportEntity[]> {
        return this.repo.find({ where: { state: 'WAITING' }, order: { received_at: 'ASC' } });
    }

    // Built reports that have a queue row.
    findQueued(): Promise<ScreeningReportEntity[]> {
        return this.repo.find({ where: { state: 'FILED', capture_id: Not(IsNull()) } });
    }

    // Built reports kept only on the gateway (no queue row), newest first.
    findStored(): Promise<ScreeningReportEntity[]> {
        return this.repo.find({
            where: { state: 'FILED', capture_id: IsNull() },
            order: { filed_at: 'DESC' },
        });
    }

    // Reports that left WAITING: built, rejected, cancelled or given up.
    findFinished(): Promise<ScreeningReportEntity[]> {
        return this.repo.find({ where: { state: Not('WAITING') } });
    }

    // Declared capture IDs of the photographs that reports still to be built need.
    async waitingCaptureIds(): Promise<string[]> {
        const rows = await this.repo.find({
            where: { state: 'WAITING' },
            select: { od_capture_id: true, os_capture_id: true },
        });
        return rows.flatMap(row => [row.od_capture_id, row.os_capture_id]);
    }

    // Reports of the given screenings, each with its queue row's status.
    async findWithDelivery(screeningIds: string[]): Promise<ReportWithDelivery[]> {
        const rows: ReportWithDelivery[] = [];
        for (let i = 0; i < screeningIds.length; i += CHUNK) {
            const reports = await this.repo.findBy({
                screening_id: In(screeningIds.slice(i, i + CHUNK)),
            });
            const captureIds = reports
                .map(report => report.capture_id)
                .filter((id): id is string => id !== null);
            const statuses = new Map<string, string>(
                captureIds.length
                    ? (
                          (await this.database.query(
                              `SELECT id, status FROM capture WHERE id IN (${captureIds.map(() => '?').join(',')})`,
                              captureIds,
                          )) as Array<{ id: string; status: string }>
                      ).map(row => [row.id, row.status])
                    : [],
            );
            for (const report of reports) {
                rows.push(
                    Object.assign(report, {
                        delivery_status: report.capture_id
                            ? (statuses.get(report.capture_id) ?? null)
                            : null,
                    }),
                );
            }
        }
        return rows;
    }
}
