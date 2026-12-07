import { DicomClient, describeFailure } from '../src/infrastructure/dicom/DicomClient';
import { BIN } from '../src/infrastructure/dicom/dicom.constants';

// The two failures this box actually produces — an unreachable PACS and a missing
// DCMTK binary — both arrive with empty stderr and no exit code. Before this mapping
// they both rendered as "exited with code unknown", which is the least useful thing
// /health could say about the most common thing that goes wrong.
describe('describeFailure', () => {
    it('names a timeout as unreachable rather than an unknown exit', () => {
        const err = { killed: true, signal: 'SIGTERM', code: null, stderr: '' };
        const detail = describeFailure(err, 'echoscu', 5000);
        expect(detail).toMatch(/timed out after 5s/);
        expect(detail).toMatch(/unreachable/);
        expect(detail).not.toMatch(/unknown/);
    });

    it('tells you how to fix a missing binary', () => {
        const err = { code: 'ENOENT', stderr: '' };
        const detail = describeFailure(err, 'storescu', 30000);
        expect(detail).toMatch(/storescu not found/);
        expect(detail).toMatch(/\*_BIN/);
    });

    it('prefers the tool stderr when there is one', () => {
        const err = { code: 1, stderr: 'E: Association Rejected: called AE unknown' };
        expect(describeFailure(err, 'echoscu', 5000)).toBe(
            'E: Association Rejected: called AE unknown',
        );
    });

    it('falls back to the exit code', () => {
        expect(describeFailure({ code: 70, stderr: '' }, 'img2dcm', 20000)).toBe(
            'exited with code 70',
        );
    });
});

// The DICOM file sits in a folder named after the accession number. A tool that names the file
// in its stderr must not carry that folder into a log line, the database or an API answer.
describe('file paths in tool output', () => {
    it('keeps only the file name of a DICOM file, on Windows and elsewhere', () => {
        const windows = {
            code: 1,
            stderr: 'E: cannot open file: C:\\ProgramData\\Visilant\\data\\ACC-4711\\0b6f4c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e.dcm: No such file',
        };
        const detail = describeFailure(windows, 'storescu', 30000);
        expect(detail).not.toMatch(/ACC-4711/);
        expect(detail).toBe(
            'E: cannot open file: 0b6f4c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e.dcm: No such file',
        );

        const posix = { code: 1, stderr: "E: Store Failed, file: '/srv/data/ACC_4711/abc.dcm'" };
        expect(describeFailure(posix, 'storescu', 30000)).toBe("E: Store Failed, file: 'abc.dcm'");
    });
});

describe('C-ECHO logging', () => {
    const node = { host: '127.0.0.1', port: 1, called_ae: 'PACS', calling_ae: 'GW' };
    let saved: string;
    beforeEach(() => {
        saved = BIN.echoscu;
        BIN.echoscu = '/nonexistent/visilant-test/echoscu';
    });
    afterEach(() => {
        BIN.echoscu = saved;
    });

    it('logs a failed echo by default, as the setup wizard check expects', async () => {
        const logger = { error: jest.fn() };
        await expect(new DicomClient(logger as never).echo(node)).rejects.toThrow(/not found/);
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('leaves the logging to the caller when asked: the health check logs changes only', async () => {
        const logger = { error: jest.fn() };
        await expect(new DicomClient(logger as never).echo(node, { log: false })).rejects.toThrow(
            /not found/,
        );
        expect(logger.error).not.toHaveBeenCalled();
    });
});
