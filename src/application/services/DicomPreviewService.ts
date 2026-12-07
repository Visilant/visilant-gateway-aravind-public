// Reads back a stored capture for the web UI: JPEG preview and tag list via DicomInspector.
import { Service } from 'typedi';
import type { CaptureEntity } from '../../infrastructure/database';
import { CaptureRepository } from '../../infrastructure/database/repositories';
import { DicomInspector } from '../../infrastructure/dicom';
import { LocalDiskStorage } from '../../infrastructure/storage';
import type { CaptureTagsDto } from '../dto';

export class CaptureNotFoundError extends Error {
    constructor(id: string) {
        super(`capture ${id} not found`);
    }
}
export class CaptureFileMissingError extends Error {
    constructor() {
        super('file no longer on disk');
    }
}
// A screening report row is a PDF document: it has no JPEG to preview and no image tags.
export class ReportPreviewUnsupportedError extends Error {
    constructor() {
        super('this row is a screening report; its PDF is at /screenings/:id/report/pdf');
    }
}
@Service()
export class DicomPreviewService {
    constructor(
        private readonly captureRepository: CaptureRepository,
        private readonly storage: LocalDiskStorage,
        private readonly inspector: DicomInspector,
    ) {}
    async locate(id: string): Promise<{ capture: CaptureEntity; absolutePath: string }> {
        const capture = await this.captureRepository.findById(id);
        if (!capture) throw new CaptureNotFoundError(id);
        if (!(await this.storage.exists(capture.dicom_path))) throw new CaptureFileMissingError();
        return { capture, absolutePath: this.storage.absolutePath(capture.dicom_path) };
    }
    async preview(id: string): Promise<Buffer> {
        try {
            return await this.inspector.extractJpeg((await this.locateImage(id)).absolutePath);
        } catch (err) {
            throw this.readError(err);
        }
    }
    async tags(id: string): Promise<CaptureTagsDto> {
        try {
            return await this.inspector.readTags((await this.locateImage(id)).absolutePath);
        } catch (err) {
            throw this.readError(err);
        }
    }
    private async locateImage(
        id: string,
    ): Promise<{ capture: CaptureEntity; absolutePath: string }> {
        const located = await this.locate(id);
        if (located.capture.kind === 'REPORT') throw new ReportPreviewUnsupportedError();
        return located;
    }
    private readError(err: unknown): unknown {
        // Retention can remove a file after locate's presence check.
        return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
            ? new CaptureFileMissingError()
            : err;
    }
    async filePath(id: string): Promise<string> {
        return (await this.locate(id)).absolutePath;
    }
}
