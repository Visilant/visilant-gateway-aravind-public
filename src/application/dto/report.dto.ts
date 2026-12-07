import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsDefined,
    IsIn,
    IsInt,
    IsString,
    Matches,
    Max,
    MaxLength,
    Min,
    Validate,
    ValidateNested,
    ValidatorConstraint,
    ValidatorConstraintInterface,
} from 'class-validator';
import {
    REPORT_EYES,
    REPORT_MODULES,
    REPORT_SCHEMA_VERSION,
    type ReportEye,
    type ReportEyeResult,
    type ReportFinding,
    type ReportModule,
    type ReportPatient,
    type ScreeningReport,
} from '../../domain/report';

// The body of PUT /screenings/:id/report. Described for the app in docs/report.md; change
// the two together. Every text field is printed on the PDF as it arrives, so each is one
// line of bounded length: the page has to stay one A4 page whatever a phone sends.

// One printable line: no control characters or line breaks, no leading or trailing space.
const LINE = /^(?=\S)[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+(?<=\S)$/u;
// A machine identifier from the phone's report config (a label, a level, a rule id).
const SLUG = /^[a-z][a-z0-9_]{0,31}$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

function Line(max: number): PropertyDecorator {
    const parts = [
        IsString(),
        MaxLength(max),
        Matches(LINE, { message: '$property must be one line of text without control characters' }),
    ];
    return (target, key) => {
        for (const part of parts) part(target, key);
    };
}

@ValidatorConstraint({ name: 'isoUtcInstant', async: false })
class IsoUtcInstant implements ValidatorConstraintInterface {
    validate(value: unknown): boolean {
        return (
            typeof value === 'string' &&
            ISO_UTC.test(value) &&
            Number.isFinite(Date.parse(value)) &&
            new Date(value).toISOString() === value
        );
    }
    defaultMessage(): string {
        return 'generated_at must be a UTC time such as 2026-12-01T09:31:07.000Z';
    }
}

// Each of the three classifiers exactly once.
@ValidatorConstraint({ name: 'eachModuleOnce', async: false })
class EachModuleOnce implements ValidatorConstraintInterface {
    validate(value: unknown): boolean {
        if (!Array.isArray(value)) return true; // IsArray reports it
        const modules = value.map(item => (item as ReportFindingDto | null)?.module);
        return REPORT_MODULES.every(module => modules.filter(m => m === module).length === 1);
    }
    defaultMessage(): string {
        return 'findings must hold pterygium, cornea and lens exactly once each';
    }
}

// The report is one table with a column per eye: both eyes list the same rows in the
// same order, and each eye names its own photograph.
@ValidatorConstraint({ name: 'sameRows', async: false })
class SameRows implements ValidatorConstraintInterface {
    validate(value: unknown): boolean {
        const eyes = value as Partial<ReportEyesDto> | null;
        const od = eyes?.OD?.findings,
            os = eyes?.OS?.findings;
        if (!Array.isArray(od) || !Array.isArray(os)) return true; // reported by the nested validation
        if (eyes?.OD?.capture_id === eyes?.OS?.capture_id) return false;
        return (
            od.length === os.length &&
            od.every(
                (finding, i) =>
                    finding?.module === os[i]?.module && finding?.heading === os[i]?.heading,
            )
        );
    }
    defaultMessage(): string {
        return 'eyes.OD and eyes.OS must list the same findings in the same order and name different captures';
    }
}

export class ReportPatientDto implements ReportPatient {
    @Line(64) id!: string;
    @Line(128) name!: string;
    @Line(32) age!: string;
    @Line(32) exam_date!: string;
}

export class ReportFindingDto implements ReportFinding {
    @IsIn(REPORT_MODULES) module!: ReportModule;
    // The row heading, for example "Lens".
    @Line(32) heading!: string;
    // The classifier's label. The gateway compares it with the AI result it holds.
    @IsString() @Matches(SLUG) label!: string;
    // The wording the operator saw, for example "Mature cataract".
    @Line(64) text!: string;
    // The confidence as printed, without the percent sign: "98" or "97.6".
    @IsString() @Matches(/^(?:100|\d{1,2})(?:\.\d)?$/) confidence_text!: string;
    @IsBoolean() flagged!: boolean;
}

export class ReportEyeDto implements ReportEyeResult {
    // The declared capture ID (Idempotency-Key) of this eye's white-light photograph.
    @IsString() @Matches(/^[A-Za-z0-9-]{1,128}$/) capture_id!: string;
    @Line(32) va!: string;
    @Line(32) bcva!: string;
    @Line(48) quality!: string;

    @IsDefined()
    @IsArray()
    @ArrayMinSize(REPORT_MODULES.length)
    @ArrayMaxSize(REPORT_MODULES.length)
    @ValidateNested({ each: true })
    @Type(() => ReportFindingDto)
    @Validate(EachModuleOnce)
    findings!: ReportFindingDto[];
}

export class ReportEyesDto implements Record<ReportEye, ReportEyeResult> {
    @IsDefined() @ValidateNested() @Type(() => ReportEyeDto) OD!: ReportEyeDto;
    @IsDefined() @ValidateNested() @Type(() => ReportEyeDto) OS!: ReportEyeDto;
}

export class ScreeningReportDto implements ScreeningReport {
    @IsIn([REPORT_SCHEMA_VERSION]) schema_version!: number;
    // "version" of the phone's report-config.json: which wording and rules produced this.
    @IsInt() @Min(1) @Max(1_000_000) config_version!: number;
    // When the phone computed the result. Becomes the PDF's creation date.
    @Validate(IsoUtcInstant) generated_at!: string;

    @IsDefined() @ValidateNested() @Type(() => ReportPatientDto) patient!: ReportPatientDto;
    @IsDefined()
    @ValidateNested()
    @Type(() => ReportEyesDto)
    @Validate(SameRows)
    eyes!: ReportEyesDto;

    @IsIn(REPORT_EYES) primary_eye!: ReportEye;
    @IsString() @Matches(SLUG) level!: string;
    @IsString() @Matches(SLUG) rule_id!: string;
    @Line(200) referral!: string;
    @Line(1000) explanation!: string;
    @Line(600) disclaimer!: string;
}
