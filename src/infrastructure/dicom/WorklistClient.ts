// Modality worklist C-FIND with findscu. Called by WorklistService. Returns raw DICOM JSON datasets.
import { diagnostics, profile } from '../diagnostics';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Inject, Service } from 'typedi';
import type { MwlNodeConfig } from '../../config';
import { visionTags } from '../../domain/vision';
import { LOGGER } from '../../tokens';
import type { Logger } from '../logger';
import { DicomClient, DicomTimeoutError, ToolMissingError } from './DicomClient';
import { BIN, NETWORK_TIMEOUT_MS } from './dicom.constants';
import { DicomJsonDataset, Tag, toCommandLineTag } from './dicom.tags';

// Tags we ask the RIS to return at the top level of each worklist response.
const RETURN_KEYS = [
    Tag.AccessionNumber,
    Tag.ReferringPhysicianName,
    Tag.PatientName,
    Tag.PatientID,
    Tag.PatientBirthDate,
    Tag.PatientSex,
    Tag.StudyInstanceUID,
    Tag.RequestedProcedureDescription,
    Tag.RequestedProcedureID,
];

// ...and inside the Scheduled Procedure Step Sequence.
const SPS_RETURN_KEYS = [
    Tag.Modality,
    Tag.ScheduledStationAETitle,
    Tag.ScheduledProcedureStepStartDate,
    Tag.ScheduledProcedureStepStartTime,
    Tag.ScheduledPerformingPhysicianName,
    Tag.ScheduledProcedureStepDescription,
    Tag.ScheduledProcedureStepID,
];

export interface WorklistQuery {
    // DICOM DA, or a DA range like "20260101-20260131". Absent means every date — the
    // Aravind MWL holds only open orders, and the pilot never filtered by date.
    scheduledDate?: string;
    patientId?: string;
    accessionNumber?: string;
}

export interface WorklistConversionCounts {
    extracted_files: number | null;
    converted_files: number;
    invalid_json: number;
    parsed_datasets: number;
}
export class WorklistQueryError extends Error {
    constructor(
        readonly code: string,
        readonly stage: 'query' | 'conversion',
    ) {
        super(
            `Worklist ${stage} failed. Open Diagnostics → Explain this worklist for the next check.`,
        );
    }
}

// Reads the modality worklist over C-FIND.
//
// Nothing is persisted: the RIS is the source of truth for what is scheduled, and the
// gateway is a passthrough. `findscu -X` writes each matching response as a file, which
// dcm2json then converts — parsing findscu's own stdout dump is not worth the effort.
@Service()
export class WorklistClient extends DicomClient {
    constructor(@Inject(LOGGER) logger: Logger) {
        super(logger);
    }

    @profile('worklist.query')
    async query(
        node: MwlNodeConfig,
        query: WorklistQuery = {},
        observe?: (counts: WorklistConversionCounts) => void,
        inspect?: (dataset: DicomJsonDataset, index: number) => void,
    ): Promise<DicomJsonDataset[]> {
        // Every response file holds patient demographics, so the whole directory is
        // temporary and removed in the finally below, success or not.
        const work = await fs.mkdtemp(path.join(os.tmpdir(), 'visilant-mwl-'));
        const counts: WorklistConversionCounts = {
            extracted_files: null,
            converted_files: 0,
            invalid_json: 0,
            parsed_datasets: 0,
        };
        let stage: 'query' | 'conversion' = 'query';

        try {
            await this.run(
                BIN.findscu,
                [
                    '-W',
                    node.host,
                    String(node.port),
                    '-aec',
                    node.called_ae,
                    '-aet',
                    node.calling_ae,
                    ...this.buildKeys(node, query),
                    '-X',
                    '-od',
                    work,
                ],
                'C-FIND (worklist)',
                NETWORK_TIMEOUT_MS,
            );

            const files = (await fs.readdir(work)).filter(name => name.endsWith('.dcm')).sort();
            counts.extracted_files = files.length;
            diagnostics.event('worklist.responses', { count: files.length });
            const datasets: DicomJsonDataset[] = [];
            stage = 'conversion';

            for (const file of files) {
                const json = await this.run(
                    BIN.dcm2json,
                    [path.join(work, file)],
                    'dcm2json',
                    NETWORK_TIMEOUT_MS,
                );
                counts.converted_files++;
                try {
                    const dataset: unknown = JSON.parse(json);
                    if (!dataset || typeof dataset !== 'object' || Array.isArray(dataset))
                        throw new Error('Invalid dataset');
                    datasets.push(dataset as DicomJsonDataset);
                    counts.parsed_datasets++;
                } catch {
                    counts.invalid_json++;
                    // One malformed response should not lose the rest of the worklist.
                    // No detail is logged: the payload is PHI.
                    this.logger.error(
                        'worklist: discarded a response that was not valid DICOM JSON',
                    );
                    continue;
                }
                inspect?.(datasets[datasets.length - 1], datasets.length);
            }

            return datasets;
        } catch (error) {
            throw new WorklistQueryError(
                error instanceof ToolMissingError
                    ? 'MWL_TOOL_UNAVAILABLE'
                    : error instanceof DicomTimeoutError
                      ? 'MWL_TIMEOUT'
                      : stage === 'conversion'
                        ? 'MWL_CONVERSION_FAILED'
                        : 'MWL_QUERY_FAILED',
                stage,
            );
        } finally {
            observe?.({ ...counts });
            await fs.rm(work, { recursive: true, force: true });
        }
    }

    // Matching keys carry a value; return keys are sent empty. Which matching keys a
    // given RIS requires is site-specific, so the procedure ID, modality and station AE
    // come from config rather than being hardcoded.
    private buildKeys(node: MwlNodeConfig, query: WorklistQuery): string[] {
        const keys: string[] = [];
        const add = (tag: string, value?: string) =>
            keys.push('-k', value ? `${toCommandLineTag(tag)}=${value}` : toCommandLineTag(tag));

        const matching: Partial<Record<string, string | undefined>> = {
            [Tag.AccessionNumber]: query.accessionNumber,
            [Tag.PatientID]: query.patientId,
            [Tag.RequestedProcedureID]: node.requested_procedure_id,
        };
        for (const tag of RETURN_KEYS) add(tag, matching[tag]);

        const sps = (tag: string, value?: string) => {
            const key = `${toCommandLineTag(Tag.ScheduledProcedureStepSequence)}[0].${toCommandLineTag(tag)}`;
            keys.push('-k', value ? `${key}=${value}` : key);
        };

        // Vision tags (mwl.vision) are return keys. A tag already requested above is not
        // sent twice.
        const vision = visionTags(node.vision);
        for (const { tag } of vision.filter(item => !item.inStep))
            if (!(RETURN_KEYS as string[]).includes(tag)) add(tag);

        sps(Tag.Modality, node.modality);
        sps(Tag.ScheduledStationAETitle, node.scheduled_station_ae);
        sps(Tag.ScheduledProcedureStepStartDate, query.scheduledDate);
        for (const tag of SPS_RETURN_KEYS) {
            if (
                tag !== Tag.Modality &&
                tag !== Tag.ScheduledStationAETitle &&
                tag !== Tag.ScheduledProcedureStepStartDate
            )
                sps(tag);
        }
        for (const { tag } of vision.filter(item => item.inStep))
            if (!(SPS_RETURN_KEYS as string[]).includes(tag)) sps(tag);

        return keys;
    }
}
