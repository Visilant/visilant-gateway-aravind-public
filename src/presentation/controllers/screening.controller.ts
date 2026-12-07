// Screening routes (register, list, status, release, and the screening report). A screening is the
// gateway-side lock on one worklist order. Logic lives in ScreeningService and ReportService.
import { createReadStream } from 'fs';
import type { Response } from 'express';
import {
    Authorized,
    BadRequestError,
    Body,
    CurrentUser,
    Get,
    HttpError,
    JsonController,
    NotFoundError,
    Param,
    Post,
    Put,
    QueryParams,
    Res,
} from 'routing-controllers';
import { Service } from 'typedi';
import { ScreeningReportDto } from '../../application/dto/report.dto';
import {
    RegisterScreeningDto,
    ReleaseScreeningDto,
    ScreeningListQueryDto,
} from '../../application/dto/screening.dto';
import {
    ReportConflictError,
    ReportPdfUnavailableError,
    ReportScreeningNotFoundError,
    ReportService,
} from '../../application/services/ReportService';
import { UserEntity } from '../../infrastructure/database';
import {
    CaptureScreeningMismatchError,
    ScreeningConflictError,
    ScreeningNotFoundError,
    ScreeningService,
} from '../../application/services/ScreeningService';

// Maps screening domain errors to HTTP. Shared with the capture upload route.
export function mapScreeningError(err: unknown): unknown {
    if (err instanceof ScreeningConflictError || err instanceof ReportConflictError)
        return new HttpError(409, err.message);
    if (
        err instanceof ScreeningNotFoundError ||
        err instanceof ReportScreeningNotFoundError ||
        err instanceof ReportPdfUnavailableError
    )
        return new NotFoundError(err.message);
    if (err instanceof CaptureScreeningMismatchError) return new BadRequestError(err.message);
    return err;
}

@JsonController('/screenings')
@Authorized()
@Service()
export class ScreeningController {
    constructor(
        private readonly service: ScreeningService,
        private readonly reports: ReportService,
    ) {}

    @Get('/capabilities')
    capabilities() {
        return this.service.capability();
    }

    @Post('/')
    async register(@Body() input: RegisterScreeningDto) {
        try {
            return await this.service.register(input);
        } catch (err) {
            throw mapScreeningError(err);
        }
    }

    @Get('/')
    list(@QueryParams() query: ScreeningListQueryDto) {
        return query.view === 'unfinished'
            ? this.service.listUnfinished()
            : this.service.list(query.view === 'all');
    }

    @Get('/:id')
    async status(@Param('id') id: string) {
        try {
            return await this.service.status(id);
        } catch (err) {
            throw mapScreeningError(err);
        }
    }

    // Any signed-in user may release; the row records who did.
    @Post('/:id/release')
    async release(
        @Param('id') id: string,
        @Body() input: ReleaseScreeningDto,
        @CurrentUser() user: UserEntity,
    ) {
        try {
            return await this.service.release(id, user.id, input.reason);
        } catch (err) {
            throw mapScreeningError(err);
        }
    }

    // The screening report result the phone showed the operator. The gateway renders the
    // PDF from it; see docs/report.md. Answers with the report's status.
    @Put('/:id/report')
    async submitReport(
        @Param('id') id: string,
        @Body() input: ScreeningReportDto,
        @CurrentUser() user: UserEntity,
    ) {
        try {
            return await this.reports.submit(id, input, user.id);
        } catch (err) {
            throw mapScreeningError(err);
        }
    }

    // The rendered PDF, for the operator page. It shows the patient: never cached.
    @Get('/:id/report/pdf')
    async reportPdf(@Param('id') id: string, @Res() res: Response) {
        try {
            const stream = createReadStream(await this.reports.pdfPath(id));
            // Headers go out only once the file is open: retention can remove it between
            // the service's check and here, and that must be a 404, not an empty 200.
            await new Promise<void>((resolve, reject) => {
                stream.once('open', () => resolve());
                stream.once('error', () =>
                    reject(new NotFoundError('The report file is no longer on disk.')),
                );
            });
            stream.on('error', () => res.destroy());
            res.on('close', () => stream.destroy());
            res.set({
                'Content-Type': 'application/pdf',
                'Content-Disposition': 'inline; filename="screening-report.pdf"',
                'Cache-Control': 'no-store',
            });
            // Sent now, as the DICOM download does: the server's fallback for an
            // unanswered request would otherwise turn this into a 404.
            res.flushHeaders();
            stream.pipe(res);
            return res;
        } catch (err) {
            throw mapScreeningError(err);
        }
    }
}
