// Express app and routing-controllers wiring. Owns the auth hooks, the response envelope, the 404
// fallback and the /ui dashboard. Controllers in ./controllers stay thin and call src/application services.
import { performance } from 'perf_hooks';
import { randomUUID } from 'crypto';
import { diagnosticContext, diagnosticId, diagnostics } from '../infrastructure/diagnostics';
import express from 'express';
import { existsSync } from 'fs';
import path from 'path';
import { createServer as createHttpServer, type Server } from 'http';
import { createServer as createHttpsServer } from 'https';
import type { Server as NetServer } from 'net';
import { UnauthorizedError, useContainer, useExpressServer } from 'routing-controllers';
import Container, { Inject, Service } from 'typedi';
import type { GatewayConfig } from '../config';
import { readTlsFiles } from '../config/tls';
import { X509Certificate } from 'crypto';
import { summarize } from '../certificate/summary';
import type { Logger } from '../infrastructure/logger';
import { CONFIG, LOGGER } from '../tokens';
import {
    AuthController,
    CaptureController,
    DiagnosticsController,
    DicomPreviewController,
    HealthController,
    ScreeningController,
    SystemController,
    TelemetryController,
    WorklistController,
} from './controllers';
import { telemetryBodyLimits } from './telemetry-limits';
import { ResponseEnvelopeInterceptor } from './response.interceptor';
import { AuthService } from '../application/services';
import type { UserEntity } from '../infrastructure/database';
import { ErrorHandlerMiddleware } from './middlewares';
import { SetupController } from './controllers/setup.controller';
import { SetupVerificationService } from '../application/services/SetupVerificationService';
import { isLoopback } from '../setup/security';
import { WorklistDiagnosticsController } from './controllers/worklist-diagnostics.controller';

// Where plain HTTP listens when HTTPS is on: this computer only.
const LOCAL_ONLY = '127.0.0.1';

@Service()
export class GatewayServer {
    private readonly servers: NetServer[] = [];

    constructor(
        @Inject(CONFIG) private readonly config: GatewayConfig,
        @Inject(LOGGER) private readonly logger: Logger,
    ) {}

    private authenticate(header: string | undefined): Promise<UserEntity | null> {
        return Container.get(AuthService).authenticate(header);
    }

    async start(): Promise<Server> {
        // routing-controllers resolves controllers and middlewares through TypeDI, so
        // they get the same singletons as everything else.
        useContainer(Container);

        const app = express();
        app.disable('x-powered-by');
        app.use((req, res, next) => {
            const start = performance.now();
            const context = {
                started_ms: start,
                run_id: diagnosticId(req.headers['x-diagnostic-run-id']),
                operation_id: diagnosticId(req.headers['x-diagnostic-operation-id']),
                request_id: diagnosticId(req.headers['x-diagnostic-request-id']) ?? randomUUID(),
            };
            res.setHeader('x-diagnostic-request-id', context.request_id);
            diagnosticContext.run(context, () => {
                let completed = false;
                const finish = (aborted: boolean) => {
                    if (completed) return;
                    completed = true;
                    diagnosticContext.run(context, () =>
                        diagnostics.event(
                            'http.request',
                            {
                                method: req.method,
                                route: req.route?.path ?? 'unmatched',
                                status: res.statusCode,
                                bytes: Number(req.headers['content-length']) || 0,
                            },
                            performance.now() - start,
                            aborted ? 'aborted' : 'ok',
                        ),
                    );
                };
                res.on('finish', () => finish(false));
                res.on('close', () => finish(!res.writableFinished));
                next();
            });
        });
        // Telemetry has its own, smaller limits, so its body is parsed first. The general
        // parser below then leaves it alone.
        app.use('/telemetry/events', ...telemetryBodyLimits());
        app.use(express.json({ limit: '1mb' }));
        if (process.env.GATEWAY_SETUP_TOKEN) {
            const verification = Container.get(SetupVerificationService);
            app.use((req, res, next) => {
                res.on('finish', () => {
                    if (res.statusCode !== 200 || isLoopback(req.socket.remoteAddress)) return;
                    const kind =
                        req.method === 'POST' && req.path === '/signin'
                            ? 'phone_signin_at'
                            : req.method === 'GET' && req.path.replace(/\/$/, '') === '/worklist'
                              ? 'worklist_at'
                              : null;
                    if (kind)
                        void verification
                            .observe(kind)
                            .catch(() => this.logger.warn('Could not record setup check.'));
                });
                next();
            });
        }

        const ui = path.join(__dirname, 'ui');
        if (existsSync(path.join(ui, 'index.html'))) {
            app.get('/ui', (_req, res) => res.sendFile(path.join(ui, 'index.html')));
            app.use(
                '/ui',
                express.static(ui, { index: 'index.html', fallthrough: true, redirect: false }),
            );
        } else {
            this.logger.warn(
                `ui directory not found at ${ui}; /ui is disabled. Run npm run build to copy it.`,
            );
        }

        useExpressServer(app, {
            controllers: [
                SetupController,
                AuthController,
                HealthController,
                SystemController,
                WorklistController,
                CaptureController,
                DiagnosticsController,
                WorklistDiagnosticsController,
                DicomPreviewController,
                ScreeningController,
                TelemetryController,
            ],
            middlewares: [ErrorHandlerMiddleware],
            interceptors: [ResponseEnvelopeInterceptor],

            // @Authorized() routes resolve through here. Rejecting returns 401 without
            // the handler ever running.
            authorizationChecker: async (action, roles) => {
                const user = await this.authenticate(action.request.headers.authorization);
                action.request.user = user ?? undefined;
                // An expired token must still trigger the UI's refresh/sign-in flow,
                // including on role-restricted routes. Valid non-admins receive 403.
                if (!user) throw new UnauthorizedError();
                return !roles.length || roles.includes(user.role);
            },
            // Supplies @CurrentUser() — which is how a capture records who took it.
            currentUserChecker: async action => {
                if (action.request.user) return action.request.user as UserEntity;
                return (await this.authenticate(action.request.headers.authorization)) ?? undefined;
            },
            // Our middleware owns the response shape; the built-in handler would leak
            // stack traces and the rejected payload.
            defaultErrorHandler: false,
            validation: {
                whitelist: true,
                forbidNonWhitelisted: true,
                // Do not echo the rejected value back. On this service a failing field
                // is a patient name or MRN, and it would otherwise land in the HTTP
                // response and every log line that records it.
                validationError: { target: false, value: false },
            },
        });

        // routing-controllers lets unmatched routes fall through to express, whose
        // default 404 is an HTML page. Every client here parses JSON.
        //
        // The headersSent guard matters: routing-controllers continues the chain after
        // its error middleware responds, so without it every handled error is followed
        // by a second write and an ERR_HTTP_HEADERS_SENT in the log.
        app.use((_req, res, next) => {
            if (res.headersSent) {
                next();
                return;
            }
            res.status(404).json({ error: 'not found' });
        });

        // Read before any port opens, so a bad certificate never leaves the gateway half-started.
        const tlsFiles = this.config.https ? readTlsFiles(this.config.https) : null;
        // With HTTPS on, phones and the network use HTTPS only. Plain HTTP stays for this
        // computer: the dashboard opened on it, and the launcher's checks.
        const httpHost = this.config.https ? LOCAL_ONLY : undefined;
        const server = await this.listen(
            createHttpServer(app),
            this.config.listen_port,
            httpHost
                ? `gateway listening on ${httpHost}:${this.config.listen_port} only (HTTPS is on) (centre ${this.config.centre_code})`
                : `gateway listening on port ${this.config.listen_port} (centre ${this.config.centre_code})`,
            httpHost,
        );
        if (tlsFiles && this.config.https) {
            try {
                await this.listen(
                    createHttpsServer(tlsFiles, app),
                    this.config.https.port,
                    `gateway serving HTTPS on port ${this.config.https.port} with certificate serial ${servedSerial(tlsFiles.cert)}`,
                );
            } catch (err) {
                await new Promise<void>(resolve => this.close(resolve));
                throw err;
            }
        }
        return server;
    }

    // Closes the HTTP and HTTPS listeners, then calls done.
    close(done: () => void): void {
        const open = this.servers.splice(0);
        let pending = open.length;
        if (pending === 0) {
            done();
            return;
        }
        for (const server of open)
            server.close(() => {
                if (--pending === 0) done();
            });
    }

    // Bound to all interfaces unless a host is given: the Android app reaches this box over
    // the hospital LAN.
    private listen<T extends NetServer>(
        server: T,
        port: number,
        message: string,
        host?: string,
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, host, () => {
                server.off('error', reject);
                this.servers.push(server);
                this.logger.info(message);
                resolve(server);
            });
        });
    }
}

function servedSerial(cert: Buffer): string {
    try {
        return summarize(new X509Certificate(cert)).serial;
    } catch {
        return 'unknown';
    }
}
