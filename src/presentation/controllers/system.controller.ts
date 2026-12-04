// GET /system/config, /system/device and /system/tls. Logic lives in SystemService and TlsService.
import { Authorized, Get, JsonController } from 'routing-controllers';
import { Service } from 'typedi';
import { SystemService } from '../../application/services/SystemService';
import { TlsService } from '../../application/services/TlsService';

@JsonController('/system')
@Authorized()
@Service()
export class SystemController {
    constructor(
        private readonly service: SystemService,
        private readonly tls: TlsService,
    ) {}
    @Get('/config') config() {
        return this.service.config();
    }
    @Get('/device') device() {
        return this.service.device();
    }
    // The served HTTPS certificate, read only. It is changed only by the gateway installer.
    @Get('/tls') tlsStatus() {
        return this.tls.status();
    }
}
