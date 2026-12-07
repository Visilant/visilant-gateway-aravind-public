import os from 'os';
import type { GatewayConfig } from '../src/config';
import { HealthService } from '../src/application/services/HealthService';
import { HealthController } from '../src/presentation/controllers/health.controller';

const config = {
    centre_code: 'VC1',
    storage_root: os.tmpdir(),
    mwl: {},
    store: {},
} as GatewayConfig;
const database = { query: jest.fn().mockResolvedValue([]) };
const repository = { countByStatus: jest.fn() };
const dicom = { echo: jest.fn().mockResolvedValue(undefined) };
const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const counts = { PENDING: 0, SENDING: 0, SENT: 0, FAILED: 0 };
let service: HealthService;
beforeEach(() => {
    jest.clearAllMocks();
    dicom.echo.mockResolvedValue(undefined);
    repository.countByStatus.mockResolvedValue(counts);
    service = new HealthService(
        config,
        database as never,
        repository as never,
        dicom as never,
        logger as never,
    );
});

it('is healthy when the nodes and storage work and nothing is parked', async () => {
    const report = await service.report();
    expect(report.status).toBe('ok');
    expect(report.detail).toBeUndefined();
    expect(report.queue).toEqual(counts);
});

it('is degraded with a count when captures need attention, even with reachable PACS', async () => {
    repository.countByStatus.mockResolvedValue({ ...counts, FAILED: 2 });
    const report = await service.report();
    expect(report.status).toBe('degraded');
    expect(report.detail).toBe('2 captures need attention');
    expect(report.dicom.store.reachable).toBe(true);
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await new HealthController(service).health(response as never);
    expect(response.status).toHaveBeenCalledWith(503);
});

it('does not report healthy if queue inspection fails', async () => {
    repository.countByStatus.mockRejectedValueOnce(new Error('queue read failed'));
    const report = await service.report();
    expect(report.status).toBe('degraded');
    expect(report.queue).toBeNull();
});

// The apps poll /health every few seconds. A PACS that is down for an hour must not write a line
// per poll: the log says when each node went away, why, and when it came back.
describe('connection check logging', () => {
    const lines = () =>
        [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls].map(
            call => String(call[0]),
        );

    it('asks the DICOM client not to log each failed echo itself', async () => {
        await service.report();
        expect(dicom.echo).toHaveBeenCalledWith(config.store, { log: false });
        expect(dicom.echo).toHaveBeenCalledWith(config.mwl, { log: false });
    });

    it('logs nothing while every node stays reachable', async () => {
        await service.report();
        await service.report();
        expect(lines()).toEqual([]);
    });

    it('logs one line when the PACS goes away, with the first reason, however often it is polled', async () => {
        dicom.echo.mockImplementation(async (node: unknown) => {
            if (node === config.store) throw new Error('DICOM C-ECHO failed: timed out after 5s.');
        });
        await service.report();
        dicom.echo.mockImplementation(async (node: unknown) => {
            if (node === config.store) throw new Error('DICOM C-ECHO failed: connection refused');
        });
        for (let i = 0; i < 20; i++) await service.report();

        expect(lines()).toHaveLength(1);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(lines()[0]).toMatch(/^PACS unreachable since \d{4}-\d{2}-\d{2}T/);
        expect(lines()[0]).toMatch(/timed out after 5s/);
        expect(lines()[0]).not.toMatch(/Worklist/);
    });

    it('logs once when it comes back, with how long it was away', async () => {
        dicom.echo.mockRejectedValue(new Error('DICOM C-ECHO failed: refused'));
        await service.report();
        await service.report();
        dicom.echo.mockResolvedValue(undefined);
        await service.report();
        await service.report();

        const all = lines();
        expect(all.filter(line => /^\w+ unreachable since/.test(line))).toHaveLength(2);
        expect(all.filter(line => /reachable again after/.test(line))).toHaveLength(2);
        expect(all).toHaveLength(4);
        expect(all.some(line => /^Worklist unreachable since/.test(line))).toBe(true);
        expect(
            all.some(line => /^PACS reachable again after \d+ s \(unreachable since /.test(line)),
        ).toBe(true);
    });
});
