import { Type } from 'class-transformer';
import {
    IsObject,
    IsOptional,
    IsString,
    Matches,
    MaxLength,
    ValidateNested,
} from 'class-validator';
import {
    VISION_PATTERN_MAX,
    VISION_TAG_MAX,
    type VisionClass,
    type VisionField,
} from '../../domain/vision';

// All three values are required. Empty means remove the corresponding filter.
export class WorklistFiltersDto {
    @IsString()
    @MaxLength(16)
    @Matches(/^[\x20-\x7e]*$/)
    requested_procedure_id!: string;
    @IsString()
    @MaxLength(16)
    @Matches(/^[\x20-\x7e]*$/)
    modality!: string;
    @IsString()
    @MaxLength(16)
    @Matches(/^[\x20-\x7e]*$/)
    scheduled_station_ae!: string;
}

export class SaveWorklistFiltersDto extends WorklistFiltersDto {
    @IsString()
    @Matches(/^[a-f0-9]{64}$/)
    revision!: string;
}

// All six values are required. Empty means not mapped; an all-empty form turns the
// config file's mapping off. Shape rules are checked by the service (visionMappingProblem).
export class WorklistVisionDto {
    @IsString()
    @MaxLength(VISION_TAG_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    va_od!: string;
    @IsString()
    @MaxLength(VISION_TAG_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    va_os!: string;
    @IsString()
    @MaxLength(VISION_TAG_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    bcva_od!: string;
    @IsString()
    @MaxLength(VISION_TAG_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    bcva_os!: string;
    @IsString()
    @MaxLength(VISION_TAG_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    text_tag!: string;
    @IsString()
    @MaxLength(VISION_PATTERN_MAX)
    @Matches(/^[\x20-\x7e]*$/)
    pattern!: string;
}

export class SaveWorklistVisionDto extends WorklistVisionDto {
    @IsString()
    @Matches(/^[a-f0-9]{64}$/)
    revision!: string;
}

// Preview: proposed filters, and optionally proposed vision fields (absent = saved ones).
export class PreviewWorklistDto extends WorklistFiltersDto {
    @IsOptional()
    @IsObject()
    @ValidateNested()
    @Type(() => WorklistVisionDto)
    vision?: WorklistVisionDto;
}

// Vision values over the usable rows of one check. Counts and classes only, never values.
export interface WorklistVisionCounts {
    mapped_fields: VisionField[];
    rows_checked: number;
    rows_complete: number;
    rows_with_missing: number;
    rows_with_unrecognised: number;
    // One count per mapped field per row that was left out, by reason.
    classes: Record<VisionClass, number>;
}

export interface WorklistCounts {
    extracted_files: number | null;
    converted_files: number;
    invalid_json: number;
    parsed_datasets: number;
    candidate_rows: number;
    accepted_rows: number;
    rejected_rows: number;
    missing_accession: number;
    missing_patient_id: number;
    missing_both: number;
    derived_study_uid: number;
    hidden_completed_rows: number | null;
    returned_rows: number | null;
}

export interface WorklistExplanation {
    id: string;
    request_id: string | null;
    started_at: string;
    duration_ms: number;
    source: 'worklist_request' | 'gateway_probe' | 'filter_preview';
    stage: 'query' | 'conversion' | 'mapping' | 'screening_filter' | 'complete';
    outcome: 'rows_available' | 'no_usable_rows' | 'no_matches' | 'all_completed' | 'failed';
    error_code: string | null;
    counts: WorklistCounts;
    filters: Record<
        'procedure' | 'modality' | 'station' | 'date' | 'patient' | 'accession',
        boolean
    >;
    vision: WorklistVisionCounts;
    phone_display: 'not_observed';
    hospital_completion: 'not_integrated';
    recording: boolean;
}
