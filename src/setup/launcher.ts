// Windows launcher process. Shows the setup wizard until config.json is valid, then spawns the gateway
// (src/index.ts) as a child and restarts it if it exits. Passes the child a per-launch setup token.
// Before the first start it settles a certificate install the installer left, and checks a newly
// committed certificate is served (CertificateLifecycle).
import 'reflect-metadata';
import path from 'path';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { SetupService } from './SetupService';
import { startSetupServer } from './server';
import { createLogger, Logger } from '../infrastructure/logger';
import { safeErrorDetail } from './safe-error';
import { stopChild } from './child-stop';
import { ChildController } from './child-controller';
import { CertificateLifecycle } from './CertificateLifecycle';
import { realProbes } from './certificate-probes';
import { CertificateCheck } from '../certificate/CertificateCheck';
import { CertificateInstaller } from '../certificate/CertificateInstaller';
import { CertificateStore } from '../certificate/CertificateStore';
import { loadVisilantRoot } from '../certificate/root';
import { installFatalHandlers } from '../fatal';

const RETRY_MS = 5000;
// The gateway's own shutdown gives up after 5 s; this is the launcher's limit after that.
const CHILD_STOP_MS = 8000;

function setupDirectory(): string {
    return path.resolve(
        process.env.GATEWAY_SETUP_DIR ??
            (process.platform === 'win32'
                ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Visilant')
                : 'data/setup'),
    );
}

// Operator-facing explanation for the most common launcher failures. Anything else keeps
// its safe detail (name, code, validation sentence) and points at the log file.
function explain(error: unknown): string {
    if ((error as { code?: unknown })?.code === 'EADDRINUSE') {
        return 'Port 8081 is already in use. Another gateway setup window or launcher may be running; close it and retry.';
    }
    return `Gateway setup could not start: ${safeErrorDetail(error)}.`;
}

async function main(directory: string, logger: Logger) {
    const logDirectory = path.join(directory, 'logs');
    const token = randomBytes(32).toString('hex');
    const configPath = path.join(directory, 'config.json');
    const control = new ChildController(
        () =>
            spawn(process.execPath, [path.join(__dirname, '../index.js')], {
                // stdout repeats gateway.log. stderr carries what the gateway says when it
                // cannot log (start-up failures, fatal errors): ChildController puts it in
                // launcher.log.
                stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
                windowsHide: true,
                env: {
                    ...process.env,
                    GATEWAY_CONFIG: configPath,
                    GATEWAY_SETUP_TOKEN: token,
                    GATEWAY_LOG_DIR: logDirectory,
                },
            }),
        logger,
        RETRY_MS,
        CHILD_STOP_MS,
    );
    const certificates = certificateLifecycle(directory, control, logger);
    const service = new SetupService(
        directory,
        logger,
        () => control.start(),
        token,
        certificates,
        certificates === undefined,
    );
    // Own the local port before touching state or starting a worker. A second launcher
    // cannot run migrations or start a competing queue worker.
    const server = await startSetupServer(service);
    try {
        await service.initialize();
    } catch (error) {
        server.close();
        throw error;
    }
    logger.info('Open gateway setup on this computer: http://127.0.0.1:8081');
    // Ask the gateway to stop over IPC: on Windows a signal would end it without its
    // shutdown code, and gateway.stopped would never be written.
    const stop = () => {
        const running = control.shutdown();
        server.close();
        if (!running) {
            process.exit(0);
            return;
        }
        void stopChild(running, CHILD_STOP_MS)
            .then(outcome => {
                if (outcome === 'killed')
                    logger.warn(
                        'The gateway did not stop within 8 seconds and was ended. Its next start reports an unclean shutdown.',
                    );
            })
            .finally(() => process.exit(0));
        setTimeout(() => process.exit(0), CHILD_STOP_MS + 2000).unref();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
}

// The certificate install flow, checked against the Visilant root shipped with the gateway.
// Without the root the gateway still starts, but Gateway Setup's Activate refuses with
// root_missing, and a certificate the installer committed is not verified (logged here).
function certificateLifecycle(
    directory: string,
    control: ChildController,
    logger: Logger,
): CertificateLifecycle | undefined {
    try {
        const root = loadVisilantRoot();
        const installer = new CertificateInstaller(
            new CertificateStore(directory),
            new CertificateCheck(root),
        );
        return new CertificateLifecycle(installer, control, realProbes(root.toString()), logger);
    } catch (error) {
        logger.error(
            `${error instanceof Error ? error.message : 'The Visilant root could not be read.'} HTTPS certificates cannot be checked until then.`,
        );
        return undefined;
    }
}

// The launcher writes its own file. The gateway child writes gateway.log in the same
// folder, so two processes never rotate one file.
const directory = setupDirectory();
const logger = createLogger({ directory: path.join(directory, 'logs'), fileName: 'launcher.log' });
installFatalHandlers(logger, 'Gateway setup');
main(directory, logger).catch(error => {
    const message = explain(error);
    logger.error(message);
    console.error(
        `${message} Preserve gateway data. Details are in ${path.join(directory, 'logs')}.`,
    );
    process.exitCode = 1;
});
