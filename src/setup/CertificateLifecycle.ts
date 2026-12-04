// The launcher's part of a certificate install: before the gateway starts, close an unfinished
// install or find a committed one; after it starts, check the new certificate is served, and
// put the previous config.json back when it is not. A bad certificate never stops a working
// gateway: the last resort is HTTP only.
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import type { Logger } from '../infrastructure/logger';
import { CertificateInstaller, Inspection } from '../certificate/CertificateInstaller';
import { InstallRecord } from '../certificate/CertificateStore';
import { NOT_SERVED_REASONS, NotServedReason } from '../certificate/codes';
import { CertificateSummary } from '../certificate/CertificateCheck';
import type { GatewayControl } from './child-controller';
import type { CertificateProbes } from './certificate-probes';

export const HEALTH_TIMEOUT_MS = 120_000;
export const HANDSHAKE_TIMEOUT_MS = 10_000;

export type VerifyOutcome = { ok: true } | { ok: false; reason: NotServedReason };

export interface CertificateStatus {
    https: { port: number } | null;
    certificate: (CertificateSummary & { installed_at: string }) | null;
    last_install: { state: string; at: string; error_code?: string } | null;
}

export class CertificateLifecycle {
    constructor(
        readonly installer: CertificateInstaller,
        private readonly control: GatewayControl,
        private readonly probes: CertificateProbes,
        private readonly logger: Pick<Logger, 'info' | 'warn' | 'error'>,
        private readonly limits = { health: HEALTH_TIMEOUT_MS, handshake: HANDSHAKE_TIMEOUT_MS },
    ) {}

    // Before the first start. True when the gateway must be verified once started.
    async beforeStart(): Promise<boolean> {
        const before = await this.installer.store.readRecord();
        const outcome = await this.installer.recover();
        if (outcome === 'none' && before && before.state !== 'rolled_back') {
            const after = await this.installer.store.readRecord();
            if (after?.state === 'rolled_back' && after.error_code === 'interrupted')
                this.logger.warn('HTTPS certificate not installed: interrupted');
        }
        return outcome === 'verify';
    }

    // The gateway was just started with a committed certificate. Checks it is served; on
    // failure restores the previous config.json and restarts.
    async verify(listenPort: number): Promise<VerifyOutcome> {
        const record = await this.installer.store.readRecord();
        const https = (await this.installer.inspect()).https;
        if (!record || record.state !== 'committed' || !https) return { ok: true };
        const reason = await this.check(record, listenPort, https.port);
        if (!reason) {
            await this.installer.markDone();
            this.logger.info(
                `HTTPS certificate installed: serial ${record.serial}, sha256 ${record.fingerprint}, by ${record.by === 'setup' ? 'setup wizard' : 'installer'}`,
            );
            return { ok: true };
        }
        await this.rollBack(record, listenPort, reason);
        return { ok: false, reason };
    }

    private async check(
        record: InstallRecord,
        listenPort: number,
        httpsPort: number,
    ): Promise<NotServedReason | null> {
        const health = await this.probes.health(
            listenPort,
            this.limits.health,
            this.control.exited(),
        );
        if (health !== 'ok') {
            if (await this.probes.portInUse(httpsPort).catch(() => false)) {
                // The gateway is down, so whatever holds the port is another program.
                return health === 'exited' ? 'port_in_use' : 'timeout';
            }
            return health === 'exited' ? 'stopped' : 'timeout';
        }
        const served = await this.probes.served(httpsPort, this.limits.handshake);
        if ('served' in served)
            return served.served === record.fingerprint ? null : 'other_certificate';
        return served.error === 'untrusted' ? 'other_certificate' : 'stopped';
    }

    private async rollBack(
        record: InstallRecord,
        listenPort: number,
        reason: NotServedReason,
    ): Promise<void> {
        await this.control.stop();
        const restored = await this.installer.rollBack(reason);
        this.logger.warn(
            `HTTPS certificate ${record.serial} rolled back: ${NOT_SERVED_REASONS[reason]}`,
        );
        this.control.start();
        if (!restored) return;
        const health = await this.probes.health(
            listenPort,
            this.limits.health,
            this.control.exited(),
        );
        if (health === 'ok') return;
        // Even the previous certificate does not start: HTTP keeps the gateway's own pages and
        // the queue working; phones on HTTPS wait and retry.
        this.logger.error(
            'The gateway did not start with its previous HTTPS certificate either. HTTPS was turned off so the gateway runs on HTTP; run the gateway installer again with the certificate file Visilant sent.',
        );
        await this.control.stop();
        await this.installer.removeHttps();
        this.control.start();
    }

    async status(): Promise<CertificateStatus> {
        const inspection: Inspection = await this.installer.inspect();
        const record = await this.installer.store.readRecord();
        const certificate = inspection.certificate;
        return {
            https: inspection.https ? { port: inspection.https.port } : null,
            certificate:
                certificate.state === 'valid'
                    ? { ...certificate.summary, installed_at: certificate.installed_at }
                    : null,
            last_install: record
                ? {
                      state: record.state,
                      at: record.at,
                      ...(record.error_code ? { error_code: record.error_code } : {}),
                  }
                : null,
        };
    }
}

// After Gateway Setup's Activate turns HTTPS on, or a rollback turns it off, the firewall rules
// are synced the way the startup task does it: the HTTPS rule while HTTPS is on, the HTTP rule
// while it is off. Only for an installed gateway (managed startup). Resolves to a sentence for
// the person when it failed, or null.
export function syncHttpsFirewall(logger: Pick<Logger, 'warn'>): Promise<string | null> {
    if (process.env.GATEWAY_MANAGED_STARTUP !== '1' || process.platform !== 'win32')
        return Promise.resolve(null);
    // runtime\node.exe → the program folder.
    const script = path.join(path.dirname(process.execPath), '..', 'firewall-sync.ps1');
    const warning =
        'Phones may be blocked by the Windows firewall. Restart this computer, or run the gateway installer again to repair it.';
    if (!existsSync(script)) return Promise.resolve(warning);
    return new Promise(resolve => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
            { timeout: 20000, windowsHide: true },
            (error, _stdout, stderr) => {
                if (!error) return resolve(null);
                logger.warn(
                    `Firewall rules not synced (exit ${(error as { code?: unknown }).code ?? 'unknown'}): ${String(stderr).slice(0, 300)}`,
                );
                resolve(warning);
            },
        );
    });
}
