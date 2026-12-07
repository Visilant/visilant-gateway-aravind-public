import { redactFilePaths } from '../src/infrastructure/logger';

// Every log line goes through redactFilePaths, so it must stay fast on any line, however long.
describe('redactFilePaths', () => {
    it('keeps only the file name of each DICOM file path, and leaves other text alone', () => {
        expect(
            redactFilePaths(
                "unlink 'C:\\data\\ACC-1\\a.dcm' and /srv/ACC_2/b.DCM, then C:\\data\\ACC-3 stays",
            ),
        ).toBe("unlink 'a.dcm' and b.DCM, then C:\\data\\ACC-3 stays");
        expect(redactFilePaths('x/ACC-4/c.dcm->y/ACC-5/d.dcm')).toBe('c.dcm->d.dcm');
        expect(redactFilePaths('out.dcm.0.raw in /tmp/w/out.dcm.0.raw')).toBe(
            'out.dcm.0.raw in out.dcm.0.raw',
        );
    });

    it('takes linear time on a long line full of slashes', () => {
        const line = 'ab/'.repeat(100_000);
        const started = Date.now();
        expect(redactFilePaths(line)).toBe(line);
        expect(redactFilePaths(`${line}x.dcm`)).toBe('x.dcm');
        expect(Date.now() - started).toBeLessThan(500);
    });
});
