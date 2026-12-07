import { createHash } from 'crypto';

// The screening report result, as the phone computed it and showed it to the operator.
// The gateway prints these strings; it never runs the decision rules. The wire contract
// is in docs/report.md and is validated by src/application/dto/report.dto.ts.
export const REPORT_SCHEMA_VERSION = 1;

export const REPORT_EYES = ['OD', 'OS'] as const;
export type ReportEye = (typeof REPORT_EYES)[number];

// The DICOM Image Laterality of each report column.
export const EYE_LATERALITY: Record<ReportEye, 'R' | 'L'> = { OD: 'R', OS: 'L' };

// The three classifiers of the AI result (src/domain/assessment.ts).
export const REPORT_MODULES = ['pterygium', 'cornea', 'lens'] as const;
export type ReportModule = (typeof REPORT_MODULES)[number];

export interface ReportFinding {
    module: ReportModule;
    heading: string;
    label: string;
    text: string;
    confidence_text: string;
    flagged: boolean;
}

export interface ReportEyeResult {
    capture_id: string;
    va: string;
    bcva: string;
    quality: string;
    findings: ReportFinding[];
}

// PATIENT DATA. Lives in the request and in files under storage_root, never in the
// database or the log.
export interface ReportPatient {
    id: string;
    name: string;
    age: string;
    exam_date: string;
}

export interface ScreeningReport {
    schema_version: number;
    config_version: number;
    generated_at: string;
    patient: ReportPatient;
    eyes: Record<ReportEye, ReportEyeResult>;
    primary_eye: ReportEye;
    level: string;
    rule_id: string;
    referral: string;
    explanation: string;
    disclaimer: string;
}

// Why the gateway refused a report after checking it against the captures it holds. A
// fixed list, never free text, so no patient value can reach the database through it.
export const REPORT_REJECT_REASONS = [
    'capture_not_declared', // an eye's capture_id is not one of the screening's captures
    'capture_file_missing', // the photograph is no longer on the gateway
    'wrong_eye', // the capture is not a photograph of that eye
    'assessment_not_ready', // the capture has no white-light AI result with status ready
    'findings_mismatch', // a finding's label differs from the AI result the gateway holds
    'patient_mismatch', // patient.id differs from the Patient ID in the photographs
] as const;
export type ReportRejectReason = (typeof REPORT_REJECT_REASONS)[number];

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, item]) => item !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

// Identifies a report for idempotent replay. The patient block is left out on purpose:
// this hash is stored in SQLite, and nothing derived from patient identity goes there.
export function reportContentHash(report: ScreeningReport): string {
    const { patient: _patient, ...content } = report;
    return createHash('sha256').update(canonical(content)).digest('hex');
}

// A plain copy with exactly the contract's keys, for writing to disk.
export function toPlainReport(report: ScreeningReport): ScreeningReport {
    const eye = (source: ReportEyeResult): ReportEyeResult => ({
        capture_id: source.capture_id,
        va: source.va,
        bcva: source.bcva,
        quality: source.quality,
        findings: source.findings.map(finding => ({
            module: finding.module,
            heading: finding.heading,
            label: finding.label,
            text: finding.text,
            confidence_text: finding.confidence_text,
            flagged: finding.flagged,
        })),
    });
    return {
        schema_version: report.schema_version,
        config_version: report.config_version,
        generated_at: report.generated_at,
        patient: {
            id: report.patient.id,
            name: report.patient.name,
            age: report.patient.age,
            exam_date: report.patient.exam_date,
        },
        eyes: { OD: eye(report.eyes.OD), OS: eye(report.eyes.OS) },
        primary_eye: report.primary_eye,
        level: report.level,
        rule_id: report.rule_id,
        referral: report.referral,
        explanation: report.explanation,
        disclaimer: report.disclaimer,
    };
}
