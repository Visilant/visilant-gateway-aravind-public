import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { ScreeningEntity } from './Screening.entity';

// WAITING: the result is on disk and the report is not built yet (captures still to
//          arrive, or a build that failed and is tried again).
// FILED:   the PDF is built. With report.send_to_pacs on, capture_id names the queue row
//          that delivers it; with it off the PDF stays on this box and capture_id is NULL.
// REJECTED, CANCELLED, FAILED: final, no PDF. `reason` says why.
export const REPORT_STATES = ['WAITING', 'FILED', 'REJECTED', 'CANCELLED', 'FAILED'] as const;
export type ReportState = (typeof REPORT_STATES)[number];

// One screening report per screening: what the phone sent and what became of it.
//
// The row carries NO patient data. The result itself (which holds the patient's name) is
// a file under storage_root while the report waits, and is deleted once the PDF exists.
// content_sha256 is taken over the result without its patient block.
@Entity('screening_report')
@Index('idx_screening_report_state', ['state'])
export class ScreeningReportEntity {
    @PrimaryColumn({ type: 'text' })
    screening_id!: string;

    @ManyToOne(() => ScreeningEntity, { onDelete: 'RESTRICT' })
    @JoinColumn({ name: 'screening_id' })
    screening?: ScreeningEntity;

    @Column({ type: 'text' })
    state!: ReportState;

    // A reject reason (src/domain/report.ts), or 'render_failed'. NULL otherwise.
    @Column({ type: 'text', nullable: true })
    reason!: string | null;

    @Column({ type: 'text' })
    content_sha256!: string;

    @Column({ type: 'integer' })
    schema_version!: number;

    @Column({ type: 'integer' })
    config_version!: number;

    @Column({ type: 'text' })
    generated_at!: string; // ISO8601, from the phone

    @Column({ type: 'text' })
    primary_eye!: string;

    @Column({ type: 'text' })
    level!: string;

    @Column({ type: 'text' })
    rule_id!: string;

    // Declared capture IDs of the two white-light photographs the report was made from.
    // While the report is WAITING their files are kept, whatever `retention` says.
    @Column({ type: 'text' })
    od_capture_id!: string;

    @Column({ type: 'text' })
    os_capture_id!: string;

    @Column({ type: 'integer', default: 0 })
    render_attempts!: number;

    // The last build failure: a tool's own message, never patient data.
    @Column({ type: 'text', nullable: true })
    last_error!: string | null;

    // The capture row (kind REPORT) that carries the Encapsulated PDF to the PACS.
    @Column({ type: 'text', nullable: true })
    capture_id!: string | null;

    @Column({ type: 'text' })
    received_at!: string; // ISO8601

    @Column({ type: 'text', nullable: true })
    received_by!: string | null;

    @Column({ type: 'text', nullable: true })
    filed_at!: string | null; // ISO8601
}
