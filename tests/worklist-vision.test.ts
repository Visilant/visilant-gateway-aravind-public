import 'reflect-metadata';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { loadConfig, GatewayConfig } from '../src/config';
import {
    mappedVisionFields,
    normaliseVision,
    visionMappingProblem,
    visionTags,
} from '../src/domain/vision';
import { CreateCaptureDto } from '../src/application/dto/capture.dto';
import { parseMultipartDto } from '../src/presentation/validation';
import {
    InvalidVisionMappingError,
    WorklistSettingsService,
    visionForm,
    visionMapping,
} from '../src/application/services/WorklistSettingsService';
import { WorklistService } from '../src/application/services/WorklistService';
import { DicomJsonDataset } from '../src/infrastructure/dicom';

// Synthetic values only.
describe('normaliseVision', () => {
    it.each([
        ['6/6', '6/6'],
        [' 6/9 ', '6/9'],
        ['6/12p', '6/12P'],
        ['6/60', '6/60'],
        ['3/60', '3/60'],
        ['1/60P', '1/60P'],
        ['hm', 'HM'],
        ['CF', 'CF'],
        ['CF 1M', 'CF'],
        ['cf @ 2ft', 'CF'],
        ['CFCF', 'CF'],
        ['LP', 'PL'],
        ['LP+', 'PL'],
        ['PL+', 'PL'],
        ['PR', 'PL'],
        ['PR+', 'PL'],
        ['LP  WITH PR', 'PL'],
        ['NLP', 'NPL'],
        ['NPL', 'NPL'],
    ])('%j becomes %s', (raw, value) => {
        expect(normaliseVision(raw)).toEqual({ value });
    });

    it.each([
        [null, 'not_sent'],
        ['', 'not_sent'],
        ['   ', 'not_sent'],
        ['FIXING & FOLLOWING', 'placeholder'],
        ['F&F', 'placeholder'],
        ['-', 'placeholder'],
        ['NA', 'placeholder'],
        ['n/a', 'placeholder'],
        ['N6', 'near_vision'],
        ['N12P', 'near_vision'],
        ['6/7', 'unrecognised'],
        ['20/20', 'unrecognised'],
        ['6/6 6/9', 'unrecognised'],
        ['7/60', 'unrecognised'],
        ['GOOD', 'unrecognised'],
    ])('%j is left out as %s', (raw, missing) => {
        expect(normaliseVision(raw)).toEqual({ missing });
    });
});

describe('vision mapping shape', () => {
    it.each([
        [{ va_od: '0011,1001' }, null],
        [{ va_od: '0011,1001', bcva_os: '0040,0100[0].0011,1004' }, null],
        [{ text_tag: '0040,1400', pattern: 'RE (?<va_od>\\S+)' }, null],
        [{}, /empty/],
        [{ va_od: '0011,1001', text_tag: '0040,1400', pattern: '(?<va_os>.*)' }, /not both/],
        [{ text_tag: '0040,1400' }, /pattern is required/],
        [{ pattern: '(?<va_od>.*)' }, /text_tag is required/],
        [{ va_od: '00111001' }, /GGGG,EEEE/],
        [{ va_od: '0040,0100' }, /sequence/],
        [{ text_tag: '0040,1400', pattern: '(?<va_od>' }, /not a valid regular expression/],
        [{ text_tag: '0040,1400', pattern: '(?<vaod>.*)' }, /named group vaod/],
        [{ text_tag: '0040,1400', pattern: '\\S+' }, /at least one named group/],
        [{ va_od: '0011,1001', extra: 'x' }, /unknown key/],
    ])('%j', (mapping, problem) => {
        const result = visionMappingProblem(mapping);
        if (problem === null) expect(result).toBeNull();
        else expect(result).toMatch(problem);
    });

    it('lists the mapped fields and the tags to request, once each', () => {
        expect(mappedVisionFields({ text_tag: '0040,1400', pattern: '(?<bcva_os>\\S+)' })).toEqual([
            'bcva_os',
        ]);
        expect(mappedVisionFields(undefined)).toEqual([]);
        expect(
            visionTags({
                va_od: '0011,1001',
                va_os: '0011,1001',
                bcva_od: '0040,0100[0].0011,1003',
            }),
        ).toEqual([
            { tag: '00111001', inStep: false },
            { tag: '00111003', inStep: true },
        ]);
    });
});

describe('mwl.vision in config.json', () => {
    const base = {
        centre_code: 'SYNTHETIC',
        storage_root: '/tmp/captures',
        database_path: '/tmp/gateway.db',
        study_uid_root: '1.2.826.0.1.3680043.10.1338',
        mwl: { host: 'h', port: 104, called_ae: 'MWL', calling_ae: 'VISILANT' },
        store: { host: 'h', port: 104, called_ae: 'PACS', calling_ae: 'VISILANT' },
    };
    const load = (vision: unknown) => {
        const dir = mkdtempSync(path.join(tmpdir(), 'gw-vision-'));
        const file = path.join(dir, 'config.json');
        writeFileSync(file, JSON.stringify({ ...base, mwl: { ...base.mwl, vision } }));
        return loadConfig(file);
    };

    it('is optional', () => {
        expect(load(undefined).mwl.vision).toBeUndefined();
    });

    it('accepts separate tags and the packed text shape', () => {
        expect(load({ va_od: '0011,1001', bcva_os: '0011,1004' }).mwl.vision).toMatchObject({
            va_od: '0011,1001',
        });
        expect(
            load({ text_tag: '0040,1400', pattern: 'RE (?<va_od>\\S+) LE (?<va_os>\\S+)' }).mwl
                .vision?.text_tag,
        ).toBe('0040,1400');
    });

    it.each([
        [{}, /mwl.vision: vision is empty/],
        [{ va_od: '0011,1001', text_tag: '0040,1400', pattern: '(?<va_os>x)' }, /not both/],
        [{ va_od: 'VA' }, /mwl.vision.va_od: va_od must be a DICOM tag/],
        [{ text_tag: '0040,1400', pattern: '(?<x>' }, /mwl.vision/],
        [{ va_od: '0011,1001', vaos: '0011,1002' }, /vaos/],
    ])('rejects %j, naming the key', (vision, message) => {
        expect(() => load(vision)).toThrow(message);
    });
});

describe('vision fields setting', () => {
    const config = (vision?: object) =>
        Object.assign(new GatewayConfig(), {
            mwl: { host: 'h', port: 104, called_ae: 'MWL', calling_ae: 'V', vision },
        });
    const repo = () => {
        const saved = new Map<string, string>();
        return {
            saved,
            get: async (key: string) => saved.get(key) ?? null,
            set: async (key: string, value: string) => {
                saved.set(key, value);
            },
        };
    };
    const form = (values: object) => ({ ...visionForm(undefined), ...values });

    it('is not mapped by default, follows the config file, and is saved, restored and reset', async () => {
        expect(new WorklistSettingsService(config(), repo() as never).visionMapped()).toBe(false);
        const repository = repo();
        const service = new WorklistSettingsService(
            config({ text_tag: '0040,1400', pattern: '(?<va_od>\\S+)' }),
            repository as never,
        );
        expect(service.visionMapped()).toBe(true);
        expect(service.visionSnapshot()).toMatchObject({
            source: 'config_file',
            mapped_fields: ['va_od'],
        });

        await service.saveVision({
            ...form({ va_os: ' 0011,1002 ', bcva_os: '0011,1004' }),
            revision: service.visionSnapshot().revision,
        });
        expect(service.visionSnapshot()).toMatchObject({
            source: 'operator',
            mapped_fields: ['va_os', 'bcva_os'],
            vision: { va_os: '0011,1002', text_tag: '' },
        });

        const reboot = new WorklistSettingsService(config(), repository as never);
        await reboot.restoreAtBoot();
        const { defaults: _defaults, ...restored } = reboot.visionSnapshot();
        expect(service.visionSnapshot()).toMatchObject(restored);

        // An all-empty form turns the config file's mapping off.
        await service.saveVision({ ...form({}), revision: service.visionSnapshot().revision });
        expect(service.visionMapped()).toBe(false);
        expect(service.visionSnapshot().source).toBe('operator');

        await service.saveVision(
            { ...form({}), revision: service.visionSnapshot().revision },
            true,
        );
        expect(service.visionSnapshot()).toMatchObject({
            source: 'config_file',
            mapped_fields: ['va_od'],
        });
        expect(repository.saved.get('worklist.vision.v1')).toBe('null');
    });

    it('rejects a wrong shape and a stale revision without saving', async () => {
        const repository = repo();
        const service = new WorklistSettingsService(config(), repository as never);
        const revision = service.visionSnapshot().revision;
        await expect(
            service.saveVision({
                ...form({ va_od: '0011,1001', text_tag: '0040,1400' }),
                revision,
            }),
        ).rejects.toThrow(InvalidVisionMappingError);
        await expect(
            service.saveVision({ ...form({ va_od: '0011,1001' }), revision: 'a'.repeat(64) }),
        ).rejects.toThrow('Reload this page');
        expect(repository.saved.size).toBe(0);
        expect(() => visionMapping(form({ pattern: '(?<va_od>x)' }), 'previewed')).toThrow(
            'Vision fields were not previewed: text_tag is required with pattern',
        );
    });

    it.each([
        '{',
        '[]',
        '{"va_od":1}',
        '{"va_od":"VA"}',
        '{"text_tag":"0040,1400"}',
        '{"x":"0011,1001"}',
    ])('damaged saved vision fields fail closed: %s', async value => {
        const repository = repo();
        repository.saved.set('worklist.vision.v1', value);
        const service = new WorklistSettingsService(config(), repository as never);
        await expect(service.restoreAtBoot()).rejects.toThrow(
            'Saved worklist vision fields are invalid',
        );
    });
});

describe('reading vision from worklist rows', () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const row = (extra: DicomJsonDataset, step: DicomJsonDataset = {}): DicomJsonDataset => ({
        '00080050': { vr: 'SH', Value: ['SYNACC1'] },
        '00100020': { vr: 'LO', Value: ['SYNPID1'] },
        '0020000D': { vr: 'UI', Value: ['1.2.3'] },
        '00400100': { vr: 'SQ', Value: [{ '00400009': { vr: 'SH', Value: ['S1'] }, ...step }] },
        ...extra,
    });
    const service = (vision: object | undefined, datasets: DicomJsonDataset[]) => {
        const config = {
            study_uid_root: '1.2.826.0.1.3680043.10.1338',
            mwl: { host: 'h', port: 104, called_ae: 'W', calling_ae: 'V', vision },
        } as GatewayConfig;
        const client = { query: jest.fn().mockResolvedValue(datasets) };
        return {
            client,
            svc: new WorklistService(
                config,
                logger as never,
                client as never,
                { filter: async (entries: unknown) => entries } as never,
            ),
        };
    };

    it('leaves rows without vision keys when nothing is mapped', async () => {
        const { svc } = service(undefined, [row({ '00111001': { vr: 'LO', Value: ['6/6'] } })]);
        const [entry] = await svc.getWorklist();
        expect(JSON.stringify(entry)).not.toMatch(/va_od|6\/6/);
        const check = await svc.probe();
        expect(check.vision).toMatchObject({ mapped_fields: [], rows_checked: 0 });
    });

    it('reads separate tags, top level, private (InlineBinary) and inside the step', async () => {
        const { svc } = service(
            {
                va_od: '0011,1001',
                va_os: '0011,1002',
                bcva_od: '0040,0100[0].0011,1003',
                bcva_os: '0011,1004',
            },
            [
                row(
                    {
                        '00111001': { vr: 'LO', Value: [' 6/9 '] },
                        '00111002': {
                            vr: 'UN',
                            InlineBinary: Buffer.from('cf 1m ').toString('base64'),
                        } as never,
                        '00111004': { vr: 'LO', Value: ['N6'] },
                    },
                    { '00111003': { vr: 'LO', Value: ['6/6P'] } },
                ),
            ],
        );
        const [entry] = await svc.getWorklist();
        expect(entry).toMatchObject({ va_od: '6/9', va_os: 'CF', bcva_od: '6/6P' });
        expect(entry.bcva_os).toBeUndefined();
    });

    it('splits one packed text field with the pattern and counts what is left out', async () => {
        const pattern =
            'RE[: ]+(?<va_od>[^,]*?)\\s*(?:BCVA (?<bcva_od>[^,]*?))?,\\s*LE[: ]+(?<va_os>[^,]*?)\\s*(?:BCVA (?<bcva_os>\\S+))?$';
        const { svc } = service({ text_tag: '0040,1400', pattern }, [
            row({ '00401400': { vr: 'LT', Value: ['re: 6/18 BCVA 6/9, LE: HM'] } }),
            row({ '00401400': { vr: 'LT', Value: ['unrelated note'] } }),
            row({}),
            row({ '00401400': { vr: 'LT', Value: ['RE: 20/20 BCVA 6/6, LE: N/A BCVA 6/12'] } }),
        ]);
        const entries = await svc.getWorklist();
        expect(entries[0]).toMatchObject({ va_od: '6/18', bcva_od: '6/9', va_os: 'HM' });
        expect(entries[0].bcva_os).toBeUndefined();
        expect(entries[1].va_od).toBeUndefined();
        expect(entries[3]).toMatchObject({ bcva_od: '6/6', bcva_os: '6/12' });

        const check = await svc.probe();
        expect(check.vision).toEqual({
            mapped_fields: ['va_od', 'va_os', 'bcva_od', 'bcva_os'],
            rows_checked: 4,
            rows_complete: 0,
            rows_with_missing: 4,
            rows_with_unrecognised: 1,
            classes: {
                not_sent: 5,
                placeholder: 1,
                pattern_no_match: 4,
                near_vision: 0,
                unrecognised: 1,
            },
        });
        // Counts only: no received or parsed value reaches the check history.
        expect(JSON.stringify(svc.recent())).not.toMatch(/6\/18|HM|20\/20|unrelated/);
    });

    it('previews another mapping without changing the saved one, and none with null', async () => {
        const { svc } = service({ va_od: '0011,1001' }, [
            row({
                '00111001': { vr: 'LO', Value: ['6/6'] },
                '00111002': { vr: 'LO', Value: ['6/9'] },
            }),
        ]);
        const preview = await svc.probe(
            { requested_procedure_id: '', modality: '', scheduled_station_ae: '' },
            { va_os: '0011,1002' },
        );
        expect(preview.vision).toMatchObject({ mapped_fields: ['va_os'], rows_complete: 1 });
        const off = await svc.probe(
            { requested_procedure_id: '', modality: '', scheduled_station_ae: '' },
            null,
        );
        expect(off.vision.mapped_fields).toEqual([]);
        const [entry] = await svc.getWorklist();
        expect(entry.va_od).toBe('6/6');
    });

    it('shows parsed values per row only in the request-local inspection', async () => {
        const { svc } = service({ va_od: '0011,1001', va_os: '0011,1002' }, [
            row({
                '00111001': { vr: 'LO', Value: ['6/24'] },
                '00111002': { vr: 'LO', Value: ['?'] },
            }),
        ]);
        const inspection = await svc.inspect();
        expect(inspection.query?.vision).toEqual({ va_od: '0011,1001', va_os: '0011,1002' });
        expect(inspection.records[0].candidates[0]).toMatchObject({
            vision: { va_od: '6/24' },
            vision_missing: { va_os: 'unrecognised' },
        });
    });
});

describe('worklist entry DTO', () => {
    const entry = {
        accession_number: 'SYNTHETIC001',
        study_instance_uid: '1.2.3',
        patient_id: 'SYNTHETIC',
    };
    const parse = (extra: object) =>
        parseMultipartDto(
            CreateCaptureDto,
            {
                worklist_entry: JSON.stringify({ ...entry, ...extra }),
                laterality: 'R',
                light: 'WHITE',
            },
            ['worklist_entry'],
        );

    it('accepts the four vision keys echoed back with a capture', () => {
        expect(
            parse({ va_od: '6/9', va_os: 'CF', bcva_od: '6/6P', bcva_os: 'NPL' }).worklist_entry,
        ).toMatchObject({ va_od: '6/9', bcva_os: 'NPL' });
    });

    it.each([{ va_od: 'x'.repeat(33) }, { va_od: 6 }, { vision_od: '6/9' }])(
        'rejects %j',
        extra => {
            expect(() => parse(extra)).toThrow();
        },
    );
});
