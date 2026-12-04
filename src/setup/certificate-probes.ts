// How the launcher checks that the gateway serves the certificate just installed: its HTTP
// health answers, then a TLS handshake that trusts only the Visilant root returns the expected
// certificate.
import net from 'net';
import tls from 'tls';
import { GATEWAY_NAME } from '../certificate/CertificateCheck';

export type HealthOutcome = 'ok' | 'timeout' | 'exited';
export type ServedOutcome =
    | { served: string } // the certificate's SHA-256, lowercase hex
    | { error: 'untrusted' | 'unreachable' };

export interface CertificateProbes {
    health(port: number, timeoutMs: number, exited: Promise<void>): Promise<HealthOutcome>;
    served(port: number, timeoutMs: number): Promise<ServedOutcome>;
    // Whether another program holds the port (the gateway could not listen on it).
    portInUse(port: number): Promise<boolean>;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function realProbes(rootPem: string): CertificateProbes {
    return {
        async health(port, timeoutMs, exited) {
            let gone = false;
            void exited.then(() => {
                gone = true;
            });
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                if (gone) return 'exited';
                try {
                    await fetch(`http://127.0.0.1:${port}/health`, {
                        signal: AbortSignal.timeout(5000),
                    });
                    return 'ok';
                } catch {
                    await sleep(1000);
                }
            }
            return gone ? 'exited' : 'timeout';
        },
        served(port, timeoutMs) {
            return new Promise(resolve => {
                const socket = tls.connect({
                    host: '127.0.0.1',
                    port,
                    servername: GATEWAY_NAME,
                    ca: [rootPem],
                    rejectUnauthorized: true,
                    timeout: timeoutMs,
                });
                const done = (outcome: ServedOutcome) => {
                    socket.destroy();
                    resolve(outcome);
                };
                socket.once('secureConnect', () => {
                    const peer = socket.getPeerCertificate();
                    done({ served: (peer.fingerprint256 ?? '').replace(/:/g, '').toLowerCase() });
                });
                socket.once('timeout', () => done({ error: 'unreachable' }));
                socket.once('error', error => {
                    const code = (error as NodeJS.ErrnoException).code ?? '';
                    done({
                        error: /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH)$/.test(code)
                            ? 'unreachable'
                            : 'untrusted',
                    });
                });
            });
        },
        portInUse(port) {
            return new Promise(resolve => {
                const server = net.createServer();
                server.once('error', () => resolve(true));
                server.listen(port, '0.0.0.0', () => server.close(() => resolve(false)));
            });
        },
    };
}
