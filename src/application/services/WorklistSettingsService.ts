import { createHash } from 'crypto';
import { Inject, Service } from 'typedi';
import { GatewayConfig } from '../../config';
import { SettingRepository } from '../../infrastructure/database/repositories';
import { CONFIG } from '../../tokens';
import {
    WorklistFiltersDto,
    SaveWorklistFiltersDto,
    SaveWorklistVisionDto,
    WorklistVisionDto,
} from '../dto/worklist-diagnostics.dto';
import {
    VISION_KEYS,
    mappedVisionFields,
    visionMappingProblem,
    type VisionMapping,
} from '../../domain/vision';

const KEY = 'worklist.filters.v1';
const VISION_KEY = 'worklist.vision.v1';
const KEYS = ['requested_procedure_id', 'modality', 'scheduled_station_ae'] as const;
export class StaleWorklistSettingsError extends Error {
    constructor() {
        super('Worklist settings changed. Reload this page before saving.');
    }
}

export class InvalidVisionMappingError extends Error {
    constructor(problem: string, action: 'saved' | 'previewed') {
        super(`Vision fields were not ${action}: ${problem}. Correct the fields and try again.`);
    }
}

// The six form values, '' where not mapped.
export function visionForm(mapping?: VisionMapping | null): WorklistVisionDto {
    return Object.fromEntries(
        VISION_KEYS.map(key => [key, mapping?.[key] ?? '']),
    ) as unknown as WorklistVisionDto;
}

// Form values to a mapping: trimmed, empty keys dropped. Throws when the shape is wrong.
// An empty mapping means "not mapped".
export function visionMapping(
    form: Partial<WorklistVisionDto>,
    action: 'saved' | 'previewed',
): VisionMapping {
    const mapping: VisionMapping = {};
    for (const key of VISION_KEYS) {
        const value = (form[key] ?? '').trim();
        if (value) mapping[key] = value;
    }
    const problem = visionMappingProblem(mapping, true);
    if (problem) throw new InvalidVisionMappingError(problem, action);
    return mapping;
}

export function worklistFilters(node: Partial<WorklistFiltersDto>): WorklistFiltersDto {
    return Object.fromEntries(
        KEYS.map(key => [key, node[key] ?? '']),
    ) as unknown as WorklistFiltersDto;
}

@Service()
export class WorklistSettingsService {
    private readonly defaults: WorklistFiltersDto;
    private overridden = false;
    private readonly visionDefaults: VisionMapping | undefined;
    private visionOverridden = false;
    private transition: Promise<unknown> = Promise.resolve();
    constructor(
        @Inject(CONFIG) private readonly config: GatewayConfig,
        private readonly repository: SettingRepository,
    ) {
        this.defaults = worklistFilters(config.mwl ?? {});
        this.visionDefaults = config.mwl?.vision ? { ...config.mwl.vision } : undefined;
    }

    // True when at least one of va_od, va_os, bcva_od and bcva_os is read from the worklist,
    // by the saved vision fields or, without them, by mwl.vision in the config file.
    visionMapped(): boolean {
        return mappedVisionFields(this.config.mwl.vision).length > 0;
    }

    visionSnapshot() {
        const vision = visionForm(this.config.mwl.vision);
        const revision = createHash('sha256')
            .update(JSON.stringify([vision, this.visionOverridden]))
            .digest('hex');
        return {
            vision,
            defaults: visionForm(this.visionDefaults),
            mapped_fields: mappedVisionFields(this.config.mwl.vision),
            revision,
            source: this.visionOverridden ? 'operator' : 'config_file',
        };
    }

    saveVision(input: SaveWorklistVisionDto, reset = false) {
        const result = this.transition.then(async () => {
            if (input.revision !== this.visionSnapshot().revision)
                throw new StaleWorklistSettingsError();
            const mapping = reset ? undefined : visionMapping(input, 'saved');
            await this.repository.set(VISION_KEY, JSON.stringify(mapping ?? null));
            this.applyVision(reset ? this.visionDefaults : mapping, !reset);
            return this.visionSnapshot();
        });
        this.transition = result.catch(() => undefined);
        return result;
    }

    private applyVision(mapping: VisionMapping | undefined, overridden: boolean) {
        const node = { ...this.config.mwl };
        if (mapping && Object.keys(mapping).length) node.vision = { ...mapping };
        else delete node.vision;
        // One replacement, as for the filters.
        this.config.mwl = node;
        this.visionOverridden = overridden;
    }

    private async restoreVision(): Promise<void> {
        const saved = await this.repository.get(VISION_KEY);
        if (!saved || saved === 'null') return;
        const damaged = new Error(
            'Saved worklist vision fields are invalid. Ask support to repair the worklist.vision.v1 setting.',
        );
        let value: unknown;
        try {
            value = JSON.parse(saved);
        } catch {
            throw damaged;
        }
        // Fail closed, as for the filters: never read acuity from tags nobody chose.
        if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            Object.values(value).some(
                item => typeof item !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(item),
            ) ||
            visionMappingProblem(value, true)
        )
            throw damaged;
        this.applyVision(value as VisionMapping, true);
    }
    snapshot() {
        const filters = worklistFilters(this.config.mwl);
        const revision = createHash('sha256')
            .update(JSON.stringify([filters, this.overridden]))
            .digest('hex');
        return {
            filters,
            defaults: this.defaults,
            revision,
            source: this.overridden ? 'operator' : 'config_file',
        };
    }
    async restoreAtBoot(): Promise<void> {
        const saved = await this.repository.get(KEY);
        if (!saved || saved === 'null') return this.restoreVision();
        let value: unknown;
        try {
            value = JSON.parse(saved);
        } catch {
            throw new Error(
                'Saved worklist filters are invalid. Ask support to repair the worklist.filters.v1 setting.',
            );
        }
        // Fail closed on damaged saved settings instead of unexpectedly broadening the worklist.
        if (
            !value ||
            typeof value !== 'object' ||
            Array.isArray(value) ||
            Object.keys(value).length !== KEYS.length ||
            KEYS.some(
                key =>
                    typeof (value as Record<string, unknown>)[key] !== 'string' ||
                    !/^[\x20-\x7e]{0,16}$/.test((value as Record<string, string>)[key]),
            )
        ) {
            throw new Error(
                'Saved worklist filters are invalid. Ask support to repair the worklist.filters.v1 setting.',
            );
        }
        this.apply(value as WorklistFiltersDto, true);
        await this.restoreVision();
    }
    save(input: SaveWorklistFiltersDto, reset = false) {
        const result = this.transition.then(async () => {
            if (input.revision !== this.snapshot().revision) throw new StaleWorklistSettingsError();
            const filters = reset ? this.defaults : worklistFilters(input);
            const normalized = reset
                ? filters
                : (Object.fromEntries(
                      KEYS.map(key => [key, filters[key].trim()]),
                  ) as unknown as WorklistFiltersDto);
            await this.repository.set(KEY, JSON.stringify(reset ? null : normalized));
            this.apply(normalized, !reset);
            return this.snapshot();
        });
        this.transition = result.catch(() => undefined);
        return result;
    }
    private apply(filters: WorklistFiltersDto, overridden: boolean) {
        const node = { ...this.config.mwl };
        for (const key of KEYS) {
            if (filters[key]) node[key] = filters[key];
            else delete node[key];
        }
        // One replacement: in-flight requests retain their original snapshot.
        this.config.mwl = node;
        this.overridden = overridden;
    }
}
