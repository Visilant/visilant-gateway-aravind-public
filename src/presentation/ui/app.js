(() => {
    'use strict';
    const root = document.getElementById('root');
    const esc = value =>
        String(value ?? '').replace(
            /[&<>"']/g,
            c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
        );
    let sessionVersion = 0;
    const session = {
        get: key => sessionStorage.getItem(key),
        save(data) {
            sessionStorage.setItem('token', data.token);
            sessionStorage.setItem('refresh_token', data.refresh_token);
            if (data.user) sessionStorage.setItem('email', data.user.email);
        },
        clear() {
            sessionVersion++;
            ['token', 'refresh_token', 'email', 'signed_in_at'].forEach(key =>
                sessionStorage.removeItem(key),
            );
        },
    };
    const views = {};
    let healthCache,
        refreshing,
        routeVersion = 0,
        timer,
        notice = '',
        study,
        inspectionTimer,
        inspectionVersion = 0;
    const urls = new Set();
    // DICOM PN "FAMILY^GIVEN^MIDDLE^PREFIX^SUFFIX" -> "Given Middle Family", as the phone app shows it.
    const personName = value => {
        const [family = '', given = '', middle = ''] = String(value ?? '')
            .trim()
            .split('^')
            .map(part => part.trim());
        return [given, middle, family]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
            .replace(/(^|[\s'-])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
    };
    const date = value => (value ? new Date(value).toLocaleString() : '—');
    const time = value => (value ? new Date(value).toLocaleTimeString() : '—');
    const fmtBytes = value => {
        if (value == null) return '—';
        const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
        let n = Number(value),
            i = 0;
        while (n >= 1024 && i < units.length - 1) {
            n /= 1024;
            i++;
        }
        return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
    };
    const queueSeconds = row =>
        row.enqueued_at
            ? Math.max(
                  0,
                  Math.round(
                      ((row.sent_at ? Date.parse(row.sent_at) : Date.now()) -
                          Date.parse(row.enqueued_at)) /
                          1000,
                  ),
              )
            : null;
    const duration = seconds => (seconds == null ? '—' : `${seconds} s`);
    const pathId = value => encodeURIComponent(value);
    const linkCapture = id =>
        `<a href="#/captures/${esc(pathId(id))}">${esc(String(id).slice(0, 8))}</a>`;
    const kv = entries =>
        `<table class="rows kv"><tbody>${entries.map(([key, value]) => `<tr><td>${esc(key)}</td><td>${esc(value ?? '—')}</td></tr>`).join('')}</tbody></table>`;
    class ApiError extends Error {
        constructor(message, status) {
            super(message);
            this.status = status;
        }
    }
    const { send, readJson, isUnreachable, UnreachableError, NOT_DONE } = GatewayConnection;
    // Set when the current page could not load because the gateway did not answer, so it is
    // drawn again once the gateway is back. A page that loaded is left alone, keeping anything
    // typed into it.
    let stale = false;
    const reconnect = GatewayConnection.createReconnector({
        probe: async () => {
            healthCache = await readJson(await send('/health', { cache: 'no-store' }));
            account();
        },
        onRestore: () => {
            if (stale) return render(false);
        },
        show: value => GatewayConnection.render(document.getElementById('connection'), value),
    });
    async function request(path, init = {}, retry = true) {
        const authVersion = sessionVersion;
        const headers = new Headers(init.headers);
        if (session.get('token')) headers.set('Authorization', `Bearer ${session.get('token')}`);
        if (init.body && !(init.body instanceof FormData))
            headers.set('Content-Type', 'application/json');
        const response = await send(path, { ...init, headers, cache: 'no-store' });
        if (response.status === 401 && retry && session.get('refresh_token')) {
            refreshing ??= send('/refresh', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refresh_token: session.get('refresh_token') }),
                cache: 'no-store',
            })
                .then(async r => {
                    if (!r.ok) throw new ApiError('Sign in again', 401);
                    const data = (await readJson(r)).data;
                    if (authVersion !== sessionVersion) throw new ApiError('Sign in again', 401);
                    session.save(data);
                })
                .finally(() => {
                    refreshing = undefined;
                });
            try {
                await refreshing;
                return await request(path, init, false);
            } catch (error) {
                if (error.status !== 401) throw error;
            }
        }
        if (response.status === 401) {
            if (authVersion === sessionVersion) session.clear();
            throw new ApiError('Sign in again', 401);
        }
        if (!response.ok && path !== '/health') {
            const body = await readJson(response);
            throw new ApiError(
                body.error || `Request failed (${response.status})`,
                response.status,
            );
        }
        return response;
    }
    async function api(path, init) {
        const body = await readJson(await request(path, init));
        return Object.hasOwn(body, 'data') ? body.data : body;
    }
    async function blob(path) {
        const response = await request(path);
        let value;
        try {
            value = await response.blob();
        } catch {
            throw new UnreachableError();
        }
        return {
            blob: value,
            filename:
                /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') || '')?.[1] ||
                'download',
        };
    }
    function objectUrl(value) {
        const url = URL.createObjectURL(value);
        urls.add(url);
        return url;
    }
    async function download(path) {
        const version = routeVersion;
        const result = await blob(path);
        if (version !== routeVersion || !session.get('token')) return;
        const url = objectUrl(result.blob),
            a = document.createElement('a');
        a.href = url;
        a.download = result.filename;
        a.click();
        setTimeout(() => {
            URL.revokeObjectURL(url);
            urls.delete(url);
        }, 1000);
    }
    function clearInspection(message = '') {
        inspectionVersion++;
        clearTimeout(inspectionTimer);
        inspectionTimer = undefined;
        const target = document.getElementById('incoming-worklist-records');
        if (target) target.innerHTML = message ? `<p class="muted">${esc(message)}</p>` : '';
    }
    function cleanup() {
        clearInspection();
        clearInterval(timer);
        timer = undefined;
        urls.forEach(url => URL.revokeObjectURL(url));
        urls.clear();
        study = undefined;
    }
    function route() {
        const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
        const name = parts.shift() || 'queue';
        if (!Object.hasOwn(views, name)) {
            location.hash = '#/queue';
            return { name: 'queue', rest: [] };
        }
        return { name, rest: parts };
    }
    function account() {
        document.body.classList.toggle('signed-out', !session.get('token'));
        document.getElementById('account').innerHTML =
            `<b>${esc(session.get('email'))}</b>${esc(healthCache?.centre_code || '—')} · signed in ${esc(time(session.get('signed_in_at')))}`;
    }
    function signin(message = '') {
        // Reconnecting must not redraw the form over what is being typed.
        stale = false;
        cleanup();
        account();
        root.innerHTML = `<form class="login" id="signin"><h1>Sign in</h1><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Sign in</button><p class="error" role="alert">${esc(message)}</p></form>`;
    }
    async function render(navigate = true) {
        if (navigate) {
            routeVersion++;
            cleanup();
            notice = '';
        }
        const version = routeVersion;
        if (!session.get('token')) {
            signin();
            return;
        }
        const { name, rest } = route();
        account();
        document.querySelectorAll('[data-view]').forEach(a => {
            const active = a.dataset.view === name;
            a.classList.toggle('on', active);
            if (active) a.setAttribute('aria-current', 'page');
            else a.removeAttribute('aria-current');
        });
        if (navigate) root.innerHTML = '<p class="muted">Loading…</p>';
        try {
            const html = await views[name](rest, version);
            if (version !== routeVersion) return;
            stale = false;
            root.innerHTML =
                (notice ? `<p class="notice" role="status">${esc(notice)}</p>` : '') + html;
            if (!timer && ['queue', 'health', 'device'].includes(name))
                timer = setInterval(
                    () => {
                        // While the gateway is not answering, the reconnect banner retries.
                        if (!reconnect.offline) void render(false);
                    },
                    name === 'device' ? 5000 : 15000,
                );
        } catch (err) {
            if (version !== routeVersion) return;
            if (isUnreachable(err)) {
                stale = true;
                reconnect.lost();
                if (navigate) root.innerHTML = '<p class="muted">Waiting for the gateway…</p>';
            } else if (err.status === 401) signin();
            else root.innerHTML = `<p class="error" role="alert">${esc(err.message)}</p>`;
        }
    }
    views.queue = async rest => {
        const statuses = ['', 'PENDING', 'SENDING', 'SENT', 'FAILED'];
        const status = statuses.includes(rest[0]) ? rest[0] : '';
        const rows = await api(`/captures${status ? `?status=${encodeURIComponent(status)}` : ''}`);
        return `<h1>Queue</h1><div class="toolbar">${statuses.map(s => `<a class="${esc(s === status ? 'on' : '')}" href="#/queue${esc(s ? '/' + s : '')}">${esc(s ? s[0] + s.slice(1).toLowerCase() : 'All')}</a>`).join('')}<button data-action="sync">Sync now</button></div>
      <div class="table-scroll"><table class="rows"><thead><tr><th>Capture</th><th>Accession</th><th>Status</th><th class="num">Attempts</th><th>Created</th><th>Queued</th><th>Sent</th><th class="num">Time in queue</th><th>Last error</th><th></th></tr></thead><tbody>${rows.map(row => `<tr><td>${linkCapture(row.id)}${kindNote(row)}</td><td>${esc(row.accession_number)}</td><td>${esc(row.status)}</td><td class="num">${esc(row.attempts)}</td><td>${esc(date(row.created_at))}</td><td>${esc(date(row.enqueued_at))}</td><td>${esc(date(row.sent_at))}</td><td class="num">${esc(duration(queueSeconds(row)))}</td><td class="error">${esc(row.last_error)}</td><td>${row.status === 'FAILED' ? `<button data-action="retry" data-id="${esc(row.id)}">Retry</button>` : ''}</td></tr>`).join('')}</tbody></table></div>${rows.length ? '' : '<p class="muted">No captures.</p>'}`;
    };
    // Screenings that have not reached PACS. One that cannot finish is released here, so its
    // order returns to Patients to Screen; the gateway also releases one left idle for days.
    const releaseReasons = {
        PHONE_LOST: 'Phone lost or broken',
        CAPTURE_REJECTED: 'Image rejected or lost',
        RESHOOT: 'Needs a new screening',
        OTHER: 'Other',
        EXPIRED: 'No activity (automatic)',
    };
    const stateLabels = {
        UPLOAD_PENDING: 'Images missing',
        AWAITING_PACS: 'Sending to PACS',
        NEEDS_ATTENTION: 'Needs attention',
        RELEASED: 'Released',
    };
    // The screening report the gateway renders from the phone's result (docs/report.md).
    const reportLabels = {
        WAITING: 'Waiting for images',
        PENDING: 'Queued for PACS',
        SENDING: 'Sending to PACS',
        SENT: 'In PACS',
        STORED: 'Kept on gateway',
        FAILED: 'Failed',
        REJECTED: 'Rejected',
        CANCELLED: 'Cancelled',
    };
    const reportLabel = report =>
        report
            ? `${reportLabels[report.state] || report.state}${report.reason ? ` (${report.reason})` : ''}`
            : '—';
    const hasReportPdf = report =>
        ['PENDING', 'SENDING', 'SENT', 'STORED', 'FAILED'].includes(report?.state) &&
        report.reason !== 'render_failed';
    const kindNote = row => (row.kind === 'REPORT' ? ' <span class="muted">report</span>' : '');
    const captureCounts = row => {
        const count = status => row.captures.filter(c => c.status === status).length;
        return [
            `${count('SENT')} of ${row.captures.length} in PACS`,
            count('MISSING') && `${count('MISSING')} missing`,
            count('FAILED') && `${count('FAILED')} failed`,
        ]
            .filter(Boolean)
            .join(' · ');
    };
    views.screenings = async () => {
        const rows = await api('/screenings?view=unfinished');
        const open = rows
            .filter(row => row.state !== 'RELEASED')
            .sort((a, b) => a.last_activity_at.localeCompare(b.last_activity_at));
        const released = rows
            .filter(row => row.state === 'RELEASED')
            .sort((a, b) => b.released_at.localeCompare(a.released_at));
        const reasonPicker = `<select aria-label="Release reason"><option value="">Reason…</option>${Object.entries(
            releaseReasons,
        )
            .filter(([key]) => key !== 'EXPIRED')
            .map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`)
            .join('')}</select>`;
        return `<h1>Screenings</h1><p class="muted">Screenings not yet in PACS. Release one that cannot finish: its order returns to Patients to Screen, and images already delivered stay in PACS.</p>
      <div class="table-scroll"><table class="rows"><thead><tr><th>Accession</th><th>State</th><th>Captures</th><th>Report</th><th>Registered</th><th>Last activity</th><th></th></tr></thead><tbody>${open.map(row => `<tr><td>${esc(row.order.accession_number)}</td><td class="${esc(row.state === 'NEEDS_ATTENTION' ? 'amber' : '')}">${esc(stateLabels[row.state] || row.state)}</td><td>${esc(captureCounts(row))}</td><td>${esc(reportLabel(row.report))}</td><td>${esc(date(row.created_at))}</td><td>${esc(date(row.last_activity_at))}</td><td class="release">${reasonPicker}<button data-action="release" data-id="${esc(row.id)}" data-accession="${esc(row.order.accession_number)}">Release</button></td></tr>`).join('')}</tbody></table></div>${open.length ? '' : '<p class="muted">No screenings waiting.</p>'}
      <h2>Released</h2><div class="table-scroll"><table class="rows"><thead><tr><th>Accession</th><th>Reason</th><th>Released</th><th>By</th><th>Captures</th></tr></thead><tbody>${released.map(row => `<tr><td>${esc(row.order.accession_number)}</td><td>${esc(releaseReasons[row.release_reason] || row.release_reason)}</td><td>${esc(date(row.released_at))}</td><td>${esc(row.release_reason === 'EXPIRED' ? 'Gateway' : 'Operator')}</td><td>${esc(captureCounts(row))}</td></tr>`).join('')}</tbody></table></div>${released.length ? '' : '<p class="muted">Nothing released.</p>'}`;
    };
    const flatten = (object, prefix = '') =>
        Object.entries(object || {}).flatMap(([key, value]) => {
            const name = prefix ? `${prefix}.${key}` : key;
            return value && typeof value === 'object' && !Array.isArray(value)
                ? flatten(value, name)
                : [[name, value]];
        });
    const uptime = seconds =>
        `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
    const sparkline = values => {
        const series = values.filter(Number.isFinite);
        if (!series.length) return '<span class="muted">No samples</span>';
        const min = Math.min(...series),
            max = Math.max(...series),
            range = max - min || 1;
        const points = series
            .map(
                (value, index) =>
                    `${series.length === 1 ? 0 : (index * 220) / (series.length - 1)},${max === min ? 20 : 38 - ((value - min) / range) * 36}`,
            )
            .join(' ');
        return `<svg viewBox="0 0 220 40" role="img" aria-label="Last minute of samples"><polyline points="${esc(points)}" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>`;
    };
    views.health = async () => {
        const health = await api('/health');
        healthCache = health;
        account();
        return `<h1>Health</h1><p class="${esc(health.status === 'ok' ? '' : 'amber')}">${esc(health.status)}${health.detail ? ` · ${esc(health.detail)}` : ''}</p>
      <h2>Database</h2>${kv([['Status', health.database.detail || (health.database.reachable ? 'reachable' : 'unreachable')]])}
      <h2>Queue</h2>${kv(health.queue ? Object.entries(health.queue) : [['Status', 'unavailable']])}
      <h2>Storage</h2>${kv([
          ['Path', health.storage.path],
          ['Free disk', health.storage.detail || fmtBytes(health.storage.free_bytes)],
      ])}
      <h2>Worklist node</h2>${kv([['Status', health.dicom.mwl.detail || (health.dicom.mwl.reachable ? 'reachable' : 'unreachable')]])}
      <h2>Store node</h2>${kv([['Status', health.dicom.store.detail || (health.dicom.store.reachable ? 'reachable' : 'unreachable')]])}`;
    };
    views.config = async () => {
        const snapshot = await api('/system/config');
        return `<h1>Config</h1><p><a href="#/diagnostics/worklist">Inspect and change worklist filters</a></p>${kv(flatten(snapshot.config).sort(([a], [b]) => a.localeCompare(b)))}<h2>Runtime</h2>${kv(
            [
                ['node_version', snapshot.node_version],
                ['package_version', snapshot.package_version],
                ['uptime_seconds', uptime(snapshot.uptime_seconds)],
                ['diagnostics_env_dir', snapshot.diagnostics_env_dir],
            ],
        )}`;
    };
    views.device = async () => {
        const device = await api('/system/device');
        const gauges = [
            ['CPU', 'cpu_percent', value => `${value.toFixed(1)} %`],
            ['RSS', 'rss_bytes', fmtBytes],
            ['Heap used', 'heap_used_bytes', fmtBytes],
            ['Event loop p95', 'event_loop_p95_ms', value => `${value.toFixed(1)} ms`],
            ['Free disk', 'free_bytes', fmtBytes],
            ['DB size', 'database_bytes', fmtBytes],
        ];
        return `<h1>Device</h1><p class="muted">Sampled ${esc(date(device.current.sampled_at))} · refreshes every 5 seconds</p><div class="gauges">${gauges.map(([label, key, format]) => `<section class="gauge"><h2>${esc(label)}</h2><div class="value">${esc(device.current[key] == null ? '—' : format(device.current[key]))}</div>${sparkline(device.history.map(sample => sample[key]))}</section>`).join('')}</div>`;
    };

    const spansTable = spans =>
        `<h2>Spans</h2><table class="rows"><thead><tr><th>Name</th><th class="num">Count</th><th class="num">p50 ms</th><th class="num">p95 ms</th><th class="num">p99 ms</th><th class="num">Max ms</th></tr></thead><tbody>${spans.map(row => `<tr><td class="mono">${esc(row.name)}</td><td class="num">${esc(row.count)}${row.small_sample ? ' (small)' : ''}</td>${['p50_ms', 'p95_ms', 'p99_ms', 'max_ms'].map(key => `<td class="num">${esc(row[key].toFixed(2))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const eventsTable = events =>
        `<h2>Events</h2><table class="rows"><thead><tr><th>Name</th><th class="num">Count</th></tr></thead><tbody>${events.map(row => `<tr><td class="mono">${esc(row.name)}</td><td class="num">${esc(row.count)}</td></tr>`).join('')}</tbody></table>`;
    const captureRefs = captures =>
        captures.length
            ? captures
                  .map(
                      row => `${linkCapture(row.id)} <span class="muted">${esc(row.status)}</span>`,
                  )
                  .join(' · ')
            : '—';
    const segmentLink = id =>
        `<a class="mono" href="#/diagnostics/segments/${esc(pathId(id))}">${esc(id)}</a>`;
    // The HTTPS certificate row: read only. It is changed by running the gateway installer again.
    const tlsRow = tls =>
        tls
            ? `<h2>HTTPS certificate</h2>${kv([
                  ['HTTPS', tls.enabled ? `on, port ${tls.port}` : 'off'],
                  ['Serial', tls.certificate?.serial ?? '—'],
                  ['SHA-256', tls.certificate?.sha256 ?? '—'],
                  [
                      'Installed',
                      tls.certificate?.installed_at ? date(tls.certificate.installed_at) : '—',
                  ],
              ])}<p class="muted">To change it, run the gateway installer again on the gateway computer.</p>`
            : '';
    views.diagnostics = async rest => {
        if (rest[0] === 'worklist') return worklistDiagnostics();
        if (!rest.length) {
            const [result, tls] = await Promise.all([
                    api('/diagnostics'),
                    api('/system/tls').catch(() => null),
                ]),
                recording = result.recording;
            return `<h1>Diagnostics</h1><p><a href="#/diagnostics/worklist">Explain this worklist</a> — find out why an order is missing.</p>${tlsRow(tls)}<div class="toolbar"><span>${esc(recording.enabled ? `Recording on at ${recording.directory}` : 'Recording off')}</span>${recording.locked_by === 'env' ? '<span class="muted">Controlled by GATEWAY_DIAGNOSTICS_DIR on this process</span>' : `<button data-action="recording" data-enabled="${esc(!recording.enabled)}">${esc(recording.enabled ? 'Turn off' : 'Turn on')}</button>`}</div>
        <table class="rows"><thead><tr><th>Segment</th><th>Status</th><th>Started</th><th class="num">Bytes</th><th class="num">Dropped</th><th></th></tr></thead><tbody>${result.segments.map(segment => `<tr><td>${segmentLink(segment.id)}</td><td>${esc(segment.active ? 'recording' : segment.status)}</td><td>${esc(date(segment.started_at))}</td><td class="num">${esc(fmtBytes(segment.bytes))}</td><td class="num">${esc(segment.dropped_events)}</td><td><button data-action="archive" data-id="${esc(segment.id)}">Download</button></td></tr>`).join('')}</tbody></table>${result.segments.length ? '' : '<p class="muted">No recorded segments.</p>'}`;
        }
        if (rest.length === 2 && rest[0] === 'segments') {
            const detail = await api(`/diagnostics/segments/${pathId(rest[1])}`);
            return `<div class="crumbs"><a href="#/diagnostics">Diagnostics</a> › Segment</div><h1 class="mono">${esc(detail.segment.id)}</h1>${kv(Object.entries(detail.segment))}${detail.malformed_lines ? `<p class="amber">${esc(detail.malformed_lines)} malformed event line(s) skipped.</p>` : ''}${spansTable(detail.spans)}${eventsTable(detail.events)}
        <h2>Runs</h2><table class="rows"><thead><tr><th>Run</th><th class="num">Acknowledged</th><th class="num">Pending</th><th>Captures</th></tr></thead><tbody>${detail.runs.map(run => `<tr><td><a class="mono" href="#/diagnostics/runs/${esc(pathId(run.run_id))}">${esc(run.run_id)}</a></td><td class="num">${esc(run.acknowledged)}</td><td class="num">${esc(run.pending)}</td><td>${captureRefs(run.captures)}</td></tr>`).join('')}</tbody></table>`;
        }
        if (rest.length === 2 && rest[0] === 'runs') {
            const detail = await api(`/diagnostics/runs/${pathId(rest[1])}`);
            return `<div class="crumbs"><a href="#/diagnostics">Diagnostics</a> › Run</div><h1 class="mono">${esc(detail.run_id)}</h1><p>Segments: ${detail.segments.map(segmentLink).join(' · ') || '—'}</p>${kv(
                [
                    ['Acknowledged', detail.acknowledged],
                    ['Pending', detail.pending],
                ],
            )}${spansTable(detail.spans)}${eventsTable(detail.events)}<h2>Captures</h2><p>${captureRefs(detail.captures)}</p>`;
        }
        throw new ApiError('Diagnostic page not found', 404);
    };

    const checkSources = {
        worklist_request: 'Worklist API request (phone or other client)',
        gateway_probe: 'Gateway-only check',
        filter_preview: 'Filter preview',
    };
    const checkOutcomes = {
        rows_available: 'Usable orders found',
        no_usable_rows: 'Orders could not be used',
        no_matches: 'No matching orders received',
        all_completed: 'All usable orders already completed locally',
        failed: 'Check did not finish',
    };
    const checkErrors = {
        MWL_TOOL_UNAVAILABLE:
            'A DICOM tool could not start. Ask IT to check the installed gateway tools.',
        MWL_TIMEOUT:
            'The hospital query timed out. Ask IT to check the network and worklist server.',
        MWL_QUERY_FAILED:
            'The hospital worklist query failed. Ask IT to check the server address, port and registered gateway AE title.',
        MWL_CONVERSION_FAILED:
            'A hospital response could not be converted. Ask support to check the DICOM tools with a synthetic order.',
        ROW_MAPPING_FAILED:
            'A hospital response could not be read as a worklist row. Ask support to inspect a synthetic response.',
        SCREENING_FILTER_FAILED:
            'The gateway could not check which orders are completed. Ask support to check the gateway database.',
    };
    const filterLabels = {
        scheduled_station_ae: 'Station AE title',
        requested_procedure_id: 'Procedure ID',
        modality: 'Modality',
    };
    const visionLabels = {
        va_od: 'VA right eye (va_od)',
        va_os: 'VA left eye (va_os)',
        bcva_od: 'BCVA right eye (bcva_od)',
        bcva_os: 'BCVA left eye (bcva_os)',
    };
    const visionClassLabels = {
        not_sent: 'Not sent or empty',
        placeholder: 'Placeholder (-, NA, F&F)',
        pattern_no_match: 'Text did not match the pattern',
        near_vision: 'Near vision (N6, N8…)',
        unrecognised: 'Not a recognised value',
    };
    const STEP_PREFIX = '0040,0100[0].';
    // Mapped tags as DICOM JSON keys, split into top-level and scheduled-step tags.
    const visionTagKeys = vision => {
        const tags = vision?.text_tag
            ? [['text_tag', vision.text_tag]]
            : Object.keys(visionLabels)
                  .filter(key => vision?.[key])
                  .map(key => [key, vision[key]]);
        const key = tag => tag.replace(STEP_PREFIX, '').replace(',', '').toUpperCase();
        return {
            top: tags
                .filter(([, tag]) => !tag.startsWith(STEP_PREFIX))
                .map(([name, tag]) => [key(tag), `Vision ${name}`]),
            step: tags
                .filter(([, tag]) => tag.startsWith(STEP_PREFIX))
                .map(([name, tag]) => [key(tag), `Vision ${name}`]),
        };
    };
    const visionSummary = candidate =>
        candidate.vision_missing
            ? `<br>Vision: ${esc(
                  [
                      ...Object.entries(candidate.vision || {}).map(
                          ([field, value]) => `${field} ${value}`,
                      ),
                      ...Object.entries(candidate.vision_missing).map(
                          ([field, reason]) =>
                              `${field} left out (${visionClassLabels[reason] || reason})`,
                      ),
                  ].join(' · ') || 'none',
              )}`
            : '';
    // JSON values retain leading zeros, padding and all PN components. Never insert
    // hospital-provided markup or turn BulkDataURI values into fetched resources.
    const incomingFields = (dataset, fields) =>
        kv(
            fields.map(([tag, label]) => {
                const element = dataset && Object.hasOwn(dataset, tag) ? dataset[tag] : undefined;
                const value =
                    element === undefined
                        ? 'Not sent'
                        : !element?.Value || (Array.isArray(element.Value) && !element.Value.length)
                          ? 'Empty value'
                          : JSON.stringify(element.Value);
                return [
                    `${label} (${tag.slice(0, 4)},${tag.slice(4)})${element?.vr ? ` · ${element.vr}` : ''}`,
                    value,
                ];
            }),
        );
    function incomingRecords(result) {
        const query = result.query,
            check = result.check;
        const outcomes = {
            accepted: 'Passed required identifier checks',
            missing_accession: 'Rejected: missing accession',
            missing_patient_id: 'Rejected: missing Patient ID',
            missing_both: 'Rejected: both identifiers missing',
        };
        return `<h3>Incoming records from this gateway-only query</h3><p>${esc(date(check.started_at))} · Check ${esc(check.id)}. These are the received datasets converted to DICOM JSON, before gateway mapping. This is a fresh query using saved filters; it is not a recording of a phone request.</p>
      ${kv([
          ['MWL host / port', `${query.host}:${query.port}`],
          ['Called AE', query.called_ae],
          ['Calling AE', query.calling_ae],
          ...Object.entries(filterLabels).map(([key, label]) => [
              label,
              query[key] || '(no filter)',
          ]),
          ['Date / patient / accession matching filters', 'None'],
          [
              'Vision fields',
              query.vision
                  ? Object.entries(query.vision)
                        .map(([key, value]) => `${key} ${value}`)
                        .join(' · ')
                  : '(not mapped)',
          ],
      ])}
      <p>Values are shown as JSON: <code>[""]</code> is an empty string; “Not sent” means the tag was absent. Accepted mapping does not establish phone display or hospital completion. Completion-filter totals are in the explanation above.</p>
      ${result.omitted_records || result.omitted_candidate_details ? `<p class="amber">Inspection limit reached: ${esc(result.omitted_records)} whole records and ${esc(result.omitted_candidate_details)} candidate details omitted. Identifiers in displayed records have not been shortened. Use AEH-confirmed filters to narrow the query.</p>` : ''}
      ${
          result.records.length
              ? result.records
                    .map(record => {
                        const dataset = JSON.parse(record.dicom_json),
                            steps = dataset['00400100']?.Value,
                            visionTags = visionTagKeys(query.vision);
                        return `<article class="incoming-record"><h3>Received dataset ${esc(record.dataset_index)}</h3>
          ${incomingFields(dataset, [
              ['00080050', 'Accession Number'],
              ['00100020', 'Patient ID'],
              ['00100010', 'Patient name'],
              ['0020000D', 'Incoming Study Instance UID'],
              ['00401001', 'Requested Procedure ID'],
              ['00321060', 'Requested Procedure Description'],
              ['00081030', 'Study Description'],
              ...visionTags.top,
          ])}
          ${
              Array.isArray(steps)
                  ? steps
                        .map(
                            (step, index) =>
                                `<h4>Scheduled step ${index + 1}</h4>${incomingFields(step, [
                                    ['00400009', 'Step ID'],
                                    ['00400001', 'Station AE Title'],
                                    ['00400010', 'Station Name'],
                                    ['00080060', 'Modality'],
                                    ['00400007', 'Step Description'],
                                    ['00400002', 'Start date'],
                                    ['00400003', 'Start time'],
                                    ...visionTags.step,
                                ])}`,
                        )
                        .join('')
                  : '<p>No scheduled step values received.</p>'
          }
          ${record.candidates.length ? record.candidates.map(candidate => `<p><strong>${esc(candidate.step_index == null ? 'Fallback candidate' : `Step ${candidate.step_index}`)}: ${esc(outcomes[candidate.outcome])}</strong>${candidate.effective_study_uid ? `<br>Gateway Study UID (${esc(candidate.study_uid_source)}): <code>${esc(candidate.effective_study_uid)}</code>` : ''}${visionSummary(candidate)}</p>`).join('') : '<p>Candidate mapping details unavailable; inspect the failed stage or limits above.</p>'}
          <details><summary>All received DICOM JSON fields</summary><pre class="incoming-json">${esc(JSON.stringify(dataset, null, 2))}</pre></details></article>`;
                    })
                    .join('')
              : '<p>No parsed records available to inspect. Check the query and conversion evidence above.</p>'
      }`;
    }
    function explanation(check) {
        if (!check)
            return '<p class="muted">No worklist check observed since this gateway started. Refresh Patients to Screen on the phone, then select Refresh results. Check the phone’s gateway address if no request appears.</p>';
        const c = check.counts,
            advice = [];
        if (check.error_code)
            advice.push(checkErrors[check.error_code] || 'Ask support to inspect this check.');
        if (c.missing_accession || c.missing_both)
            advice.push(
                `${c.missing_accession + c.missing_both} ${c.missing_accession + c.missing_both === 1 ? 'candidate row has' : 'candidate rows have'} no order number. Ask AEH to put the imaging order ID into Accession Number (0008,0050) in Freedom MWL. The gateway cannot recover an order ID it did not receive.`,
            );
        if (c.missing_patient_id || c.missing_both)
            advice.push(
                `${c.missing_patient_id + c.missing_both} ${c.missing_patient_id + c.missing_both === 1 ? 'candidate row has' : 'candidate rows have'} no patient ID. Ask AEH to check Patient ID (0010,0020) in the same worklist response.`,
            );
        if (c.invalid_json)
            advice.push(
                'Some response files could not be read as DICOM JSON. These losses are separate from orders rejected for missing identifiers.',
            );
        if (check.outcome === 'no_matches')
            advice.push(
                'Check the saved filters and ask AEH whether a synthetic anterior order is published for this station. No date is assumed.',
            );
        const v = check.vision;
        if (v?.mapped_fields.length && (v.rows_with_missing || v.rows_with_unrecognised))
            advice.push(
                `${v.rows_with_missing + v.rows_with_unrecognised === 1 ? 'A usable row lacks' : 'Usable rows lack'} a vision value: ${v.rows_with_missing} with a value missing, ${v.rows_with_unrecognised} with a value the gateway does not recognise. Their reports print Not available for those values. Inspect incoming records to see what the hospital sends, and check the vision tags with AEH.`,
            );
        if (c.hidden_completed_rows)
            advice.push(
                'Orders already marked completed by this gateway are hidden. Inspect Screenings and Queue for delivery evidence.',
            );
        if (c.returned_rows)
            advice.push(
                check.source === 'worklist_request'
                    ? 'The gateway prepared these rows for the requesting client. If the phone still looks empty, check its gateway address, refresh and search.'
                    : 'This is a gateway-only result. Refresh the phone separately to check what it receives.',
            );
        return `<section class="worklist-result" aria-label="Worklist explanation"><h2>${esc(check.outcome === 'rows_available' && (c.rejected_rows || c.invalid_json) ? 'Usable orders found; some need attention' : checkOutcomes[check.outcome])}</h2>
      <p>${esc(checkSources[check.source])} · ${esc(date(check.started_at))} · ${esc(check.duration_ms)} ms</p>
      ${check.source === 'filter_preview' ? '<p class="amber">Preview check. Running it did not save the filters or vision fields.</p>' : ''}
      ${check.outcome === 'failed' ? `<p class="error">Stopped at ${esc(check.stage)}. Counts are partial; “Not reached” is not zero.</p>` : ''}
      <ol class="worklist-stages">${[
          ['Hospital files', c.extracted_files],
          ['Parsed datasets', c.parsed_datasets],
          ['Candidate steps', c.candidate_rows],
          ['Usable rows', c.accepted_rows],
          ['Hidden as completed', c.hidden_completed_rows],
          [
              check.source === 'worklist_request' ? 'Rows for client' : 'Rows available',
              c.returned_rows,
          ],
      ]
          .map(
              ([label, value]) =>
                  `<li><strong>${esc(value ?? 'Not reached')}</strong><span>${esc(label)}</span></li>`,
          )
          .join('')}</ol>
      ${advice.map(text => `<p>${esc(text)}</p>`).join('')}
      <details><summary>Field checks and request evidence</summary>${kv([
          ['Missing order number only (0008,0050)', c.missing_accession],
          ['Missing patient ID only (0010,0020)', c.missing_patient_id],
          ['Both identifiers missing', c.missing_both],
          ['Rejected rows (each counted once)', c.rejected_rows],
          ['Converted files', c.converted_files],
          ['Invalid JSON responses', c.invalid_json],
          ['Study UID derived because absent', c.derived_study_uid],
          [
              'Vision fields read',
              check.vision?.mapped_fields.length
                  ? check.vision.mapped_fields.join(', ')
                  : 'Not mapped',
          ],
          ...(check.vision?.mapped_fields.length
              ? [
                    ['Rows with every mapped vision value', check.vision.rows_complete],
                    ['Rows with a vision value missing', check.vision.rows_with_missing],
                    [
                        'Rows with a vision value not recognised',
                        check.vision.rows_with_unrecognised,
                    ],
                    ...Object.entries(visionClassLabels).map(([key, label]) => [
                        `Vision values left out: ${label}`,
                        check.vision.classes[key],
                    ]),
                ]
              : []),
          [
              'Active filter fields (values excluded)',
              Object.entries(check.filters)
                  .filter(([, active]) => active)
                  .map(([key]) => key)
                  .join(', ') || 'None',
          ],
          ['Recording was on at start', check.recording ? 'Yes' : 'No'],
          ['Check reference', check.id],
          ['HTTP request reference', check.request_id],
      ])}</details><p class="muted">Phone display: not observed. Hospital order completion: not integrated. PACS acceptance and AEH application completion are separate.</p></section>`;
    }
    async function worklistDiagnostics() {
        clearInspection();
        const [report, settings] = await Promise.all([
            api('/diagnostics/worklist'),
            api('/diagnostics/worklist/settings'),
        ]);
        const vision = settings.vision || {
            vision: {},
            mapped_fields: [],
            source: 'config_file',
            revision: '',
        };
        return `<div class="crumbs"><a href="#/diagnostics">Diagnostics</a> › Worklist</div><h1>Explain this worklist</h1>
      <p>Refresh Patients to Screen on the phone, then refresh these results. A gateway-only check queries the hospital directly and reads recorded completion state.</p>
      <div class="toolbar"><button data-action="check-refresh">Refresh results</button><button data-action="worklist-check">Run gateway-only check</button><button data-action="worklist-support">Download support summary</button></div>
      <p class="muted">Build: ${esc(report.build)} · Node ${esc(report.node_version)} · Recording ${report.recording ? 'on' : 'off'} (<a href="#/diagnostics">change recording</a>). Last 20 checks in this process; this list clears on restart. Recorded counters remain in diagnostic archives.</p>
      <div id="worklist-result" aria-live="polite">${explanation(report.checks[0])}</div>
      <section aria-label="Incoming MWL records"><h2>Inspect incoming MWL records</h2>
        <p>Show actual identifiers and rejected records from a fresh query using the saved filters. Patient data stays in this temporary view and is excluded from support summaries and diagnostic archives. The view clears after five minutes, on refresh, or when you leave this page.</p>
        ${settings.can_edit ? '<div class="toolbar"><button data-action="worklist-inspect">Inspect incoming records</button><button data-action="worklist-inspection-clear">Clear records</button></div>' : '<p class="muted">An administrator account is needed to inspect patient records.</p>'}
        <div id="incoming-worklist-records" aria-live="polite"></div></section>
      <h2>Recent checks at last refresh</h2><div class="table-scroll"><table class="rows"><thead><tr><th>Time</th><th>Source</th><th>Result</th><th></th></tr></thead><tbody>${report.checks.map(check => `<tr><td>${esc(date(check.started_at))}</td><td>${esc(checkSources[check.source])}</td><td>${esc(checkOutcomes[check.outcome])}</td><td><button data-action="worklist-detail" data-id="${esc(check.id)}">View</button></td></tr>`).join('')}</tbody></table></div>
      <h2>Worklist filters</h2><p>Use the values confirmed by AEH for anterior imaging. Blank means no filter for that field. Procedure ID is different from the examination description; OP may also include fundus orders.</p>
      <p>Current source: ${settings.source === 'operator' ? 'saved in this dashboard (overrides the config file)' : 'config file'}. Saved changes apply to the next request and survive restart.</p>
      <form id="worklist-filters" data-revision="${esc(settings.revision)}" class="worklist-filters"><fieldset ${settings.can_edit ? '' : 'disabled'}><legend>Filters used for the hospital query</legend>
      ${Object.entries(filterLabels)
          .map(
              ([key, label]) =>
                  `<label>${esc(label)}<input name="${esc(key)}" value="${esc(settings.filters[key])}" maxlength="16" autocomplete="off"></label>`,
          )
          .join('')}</fieldset>
      ${settings.can_edit ? '<div class="toolbar"><button type="button" data-action="worklist-preview">Preview these filters</button><button type="submit">Save filters</button><button type="button" data-action="worklist-reset">Restore config-file filters</button></div>' : '<p class="muted">An administrator account is needed to change filters.</p>'}
      <p class="error" role="alert"></p></form>
      <p>Previewing queries the hospital without saving. Saving affects which orders every connected phone sees. These controls cannot fill an empty hospital order number.</p>
      <h2>Vision fields</h2><p>Which worklist tags carry visual acuity (VA) and best corrected visual acuity (BCVA) for the screening report. Use either one tag per value, or one text tag and a pattern whose named groups are <code>va_od</code>, <code>va_os</code>, <code>bcva_od</code> and <code>bcva_os</code>. Write a tag as <code>GGGG,EEEE</code>, or <code>0040,0100[0].GGGG,EEEE</code> for a tag inside the scheduled step. Blank means not read. Inspect incoming records to find the tags.</p>
      <p>Current source: ${vision.source === 'operator' ? 'saved in this dashboard (overrides the config file)' : 'config file'}. Fields read: ${esc(vision.mapped_fields.join(', ') || 'none')}.</p>
      <form id="worklist-vision" data-revision="${esc(vision.revision)}" class="worklist-filters"><fieldset ${settings.can_edit ? '' : 'disabled'}><legend>One tag per value</legend>
      ${Object.entries(visionLabels)
          .map(
              ([key, label]) =>
                  `<label>${esc(label)}<input name="${esc(key)}" value="${esc(vision.vision[key] ?? '')}" maxlength="22" placeholder="GGGG,EEEE" autocomplete="off"></label>`,
          )
          .join('')}</fieldset>
      <fieldset ${settings.can_edit ? '' : 'disabled'}><legend>Or one text tag and a pattern</legend>
      <label>Text tag<input name="text_tag" value="${esc(vision.vision.text_tag ?? '')}" maxlength="22" placeholder="GGGG,EEEE" autocomplete="off"></label>
      <label>Pattern<input name="pattern" value="${esc(vision.vision.pattern ?? '')}" maxlength="512" placeholder="RE (?&lt;va_od&gt;\\S+) LE (?&lt;va_os&gt;\\S+)" autocomplete="off"></label></fieldset>
      ${settings.can_edit ? '<div class="toolbar"><button type="button" data-action="worklist-vision-preview">Preview these vision fields</button><button type="submit">Save vision fields</button><button type="button" data-action="worklist-vision-reset">Restore config-file vision fields</button></div>' : '<p class="muted">An administrator account is needed to change vision fields.</p>'}
      <p class="error" role="alert"></p></form>
      <p>A preview uses the filters above and these vision fields, and shows counts only. Values are normalised to 6/5 to 6/60, 5/60 to 1/60 (optional P), CF, HM, PL and NPL; anything else is left out and counted.</p>
      <p><a href="#/health">Connection health</a> · <a href="#/screenings">Screenings</a> · <a href="#/queue">Image delivery queue</a></p>`;
    }
    const formVision = form =>
        Object.fromEntries(
            [...Object.keys(visionLabels), 'text_tag', 'pattern'].map(key => [
                key,
                form.elements[key].value.trim(),
            ]),
        );
    document.addEventListener('submit', async event => {
        if (event.target.id !== 'worklist-vision') return;
        event.preventDefault();
        const form = event.target,
            version = routeVersion,
            fields = formVision(form);
        if (
            !confirm(
                `Read vision from these tags for every screening report?\n${
                    Object.entries(fields)
                        .filter(([, value]) => value)
                        .map(([key, value]) => `${key}: ${value}`)
                        .join('\n') || '(no vision fields: none are read)'
                }`,
            )
        )
            return;
        const button = form.querySelector('[type="submit"]');
        button.disabled = true;
        try {
            await api('/diagnostics/worklist/settings/vision', {
                method: 'PUT',
                body: JSON.stringify({ ...fields, revision: form.dataset.revision }),
            });
            if (version !== routeVersion) return;
            notice = 'Vision fields saved. Refresh the phone to use them.';
            await render(false);
        } catch (error) {
            if (isUnreachable(error)) reconnect.lost();
            if (version === routeVersion)
                form.querySelector('.error').textContent = isUnreachable(error)
                    ? NOT_DONE
                    : error.message;
        } finally {
            button.disabled = false;
        }
    });
    const formFilters = form =>
        Object.fromEntries(
            Object.keys(filterLabels).map(key => [key, form.elements[key].value.trim()]),
        );
    document.addEventListener('submit', async event => {
        if (event.target.id !== 'worklist-filters') return;
        event.preventDefault();
        const form = event.target,
            version = routeVersion,
            fields = formFilters(form);
        if (
            !confirm(
                `Apply these filters to all connected phones?\n${Object.entries(fields)
                    .map(([key, value]) => `${filterLabels[key]}: ${value || '(no filter)'}`)
                    .join('\n')}`,
            )
        )
            return;
        const button = form.querySelector('[type="submit"]');
        button.disabled = true;
        try {
            await api('/diagnostics/worklist/settings', {
                method: 'PUT',
                body: JSON.stringify({ ...fields, revision: form.dataset.revision }),
            });
            if (version !== routeVersion) return;
            notice = 'Filters saved. Refresh the phone to use them.';
            await render(false);
        } catch (error) {
            if (isUnreachable(error)) reconnect.lost();
            if (version === routeVersion)
                form.querySelector('.error').textContent = isUnreachable(error)
                    ? NOT_DONE
                    : error.message;
        } finally {
            button.disabled = false;
        }
    });

    // Clinically reviewed display text shared with the phone's AssessmentSummary.
    const labels = {
        normal: 'Normal appearance',
        active_infection: 'Active infection',
        scar: 'Corneal scar',
        clear: 'Clear lens',
        immature: 'Immature cataract',
        mature: 'Mature cataract',
        pciol: 'Intraocular lens',
        abstain: 'Unable to classify',
        positive: 'Pterygium detected',
        negative: 'Pterygium not detected',
    };
    const findings = tags => {
        if (tags.assessment_error)
            return '<p class="error">AI assessment could not be read from this file.</p>';
        const assessment = tags.assessment;
        if (!assessment)
            return '<p class="none">No AI findings. The model runs on verified white-light captures only.</p>';
        if (assessment.status === 'unavailable')
            return '<p class="none">AI assessment unavailable for this image.</p>';
        return `<table class="findings"><thead><tr><th>AI finding</th><th>Result</th><th>Score</th></tr></thead><tbody>${[
            'cornea',
            'lens',
            'pterygium',
        ]
            .map(key => {
                const task = assessment[key],
                    flagged = task && !['normal', 'clear', 'negative'].includes(task.label);
                const probabilities = task
                    ? Object.entries(task.probabilities)
                          .map(([label, value]) => `${label} ${Number(value).toFixed(2)}`)
                          .join(' · ')
                    : '';
                return `<tr><td class="task">${esc(key[0].toUpperCase() + key.slice(1))}</td><td class="result ${esc(flagged ? 'flag' : '')}">${esc(task ? labels[task.label] || task.label : 'Unavailable')}${task ? `<div class="probs">${esc(probabilities)}${key === 'pterygium' ? `<br>threshold ${esc(Number(task.positiveThreshold).toFixed(2))}` : ''}</div>` : ''}</td><td>${esc(task ? Number(task.confidence).toFixed(2) : '—')}</td></tr>`;
            })
            .join(
                '',
            )}</tbody></table><div class="model">${esc(assessment.modelRevision)}${assessment.elapsedMs == null ? '' : ` · ${esc(assessment.elapsedMs)} ms on device`}</div>`;
    };
    const tagNames = [
        ['(0010,0010)', 'Patient name', 'patient_name'],
        ['(0010,0020)', 'Patient ID', 'patient_id'],
        ['(0010,0030)', 'Birth date', 'patient_birth_date'],
        ['(0010,0040)', 'Sex', 'patient_sex'],
        ['(0008,0050)', 'Accession', 'accession_number'],
        ['(0020,000D)', 'Study Instance UID', 'study_instance_uid'],
        ['(0020,000E)', 'Series Instance UID', 'series_instance_uid'],
        ['(0008,0018)', 'SOP Instance UID', 'sop_instance_uid'],
        ['(0008,0060)', 'Modality', 'modality'],
        ['(0020,0062)', 'Image Laterality', 'image_laterality'],
        ['(0008,2218)', 'Anatomic region', 'anatomic_region'],
        ['(0022,0016)', 'Illumination Type Code', 'illumination'],
        ['(0022,0017)', 'Light path filter', 'light_path_filter'],
        ['(0002,0010)', 'Transfer Syntax', 'transfer_syntax_uid'],
        ['(0011,0010)', 'Private Creator', 'private_creator'],
        ['(0011,1001)', 'Assessment JSON', 'assessment'],
    ];
    const tagsBlock = tags =>
        `<details class="tags"><summary>DICOM tags</summary><table><tbody>${tagNames.map(([code, label, key]) => `<tr><td>${esc(code)}</td><td>${esc(label)}</td><td>${esc(tags[key] && typeof tags[key] === 'object' ? JSON.stringify(tags[key]) : (tags[key] ?? '—'))}</td></tr>`).join('')}</tbody></table></details>`;
    const lightLabel = tags => {
        if (tags?.illumination?.code_value === 'R-1020F') return 'Slit';
        if (tags?.light_path_filter?.code_value === '111603') return 'Blue light';
        if (
            tags?.illumination?.code_value === 'R-1020E' &&
            tags?.light_path_filter?.code_value === '111609'
        )
            return 'White light';
        return 'Capture';
    };
    const captureBlock = item => {
        const { row, tags, url, error } = item;
        if (!row.file_present || item.missing)
            return `<section class="capture"><div class="title"><h2>Capture ${esc(row.id.slice(0, 8))}</h2></div><div class="removed">file removed</div></section>`;
        return `<section class="capture"><div class="title"><h2>${esc(lightLabel(tags))}</h2><button data-action="dicom" data-id="${esc(row.id)}">Download .dcm</button></div>${url ? `<div class="image"><img src="${esc(url)}" alt="${esc((tags?.image_laterality === 'L' ? 'Left eye' : tags?.image_laterality === 'R' ? 'Right eye' : 'Eye') + ' capture')}" /></div>` : '<div class="removed">Preview unavailable</div>'}<div>${error ? `<p class="error">${esc(error)}</p>` : tags ? findings(tags) : '<p class="none">Findings unavailable.</p>'}</div>${tags ? tagsBlock(tags) : ''}</section>`;
    };
    const reportBlock = screening =>
        `<section class="capture"><div class="title"><h2>Screening report</h2>${hasReportPdf(screening.report) ? `<button data-action="report-pdf" data-id="${esc(screening.id)}">Download PDF</button>` : ''}</div><div><p>${esc(reportLabel(screening.report))}</p></div></section>`;
    views.captures = async (rest, version) => {
        if (!rest.length) {
            const rows = await api('/captures'),
                groups = new Map();
            for (const row of rows) {
                if (!groups.has(row.accession_number)) groups.set(row.accession_number, []);
                groups.get(row.accession_number).push(row);
            }
            return `<h1>Captures</h1><table class="rows"><thead><tr><th>Capture</th><th>Status</th><th>Created</th><th>Sent</th><th>File</th></tr></thead><tbody>${[...groups].map(([accession, group]) => `<tr class="group"><td colspan="5">${group[0].file_present ? `<a href="#/captures/${esc(pathId(group[0].id))}">${esc(accession)}</a>` : esc(accession)}</td></tr>${group.map(row => `<tr><td>${row.file_present ? linkCapture(row.id) : esc(row.id.slice(0, 8))}${kindNote(row)}</td><td>${esc(row.status)}</td><td>${esc(date(row.created_at))}</td><td>${esc(date(row.sent_at))}</td><td>${esc(row.file_present ? 'on disk' : 'file removed')}</td></tr>`).join('')}`).join('')}</tbody></table>${rows.length ? '' : '<p class="muted">No captures.</p>'}`;
        }
        if (rest.length !== 1) throw new ApiError('Capture page not found', 404);
        const id = rest[0];
        if (!study || study.id !== id) {
            const row = await api(`/captures/${pathId(id)}`);
            const [siblings, config] = await Promise.all([
                api(`/captures?study_instance_uid=${encodeURIComponent(row.study_instance_uid)}`),
                api('/system/config'),
            ]);
            // A report row is a PDF document: it has no preview and no image tags. The study's
            // reports come from its screenings instead, which also covers one kept on the gateway.
            const screenings = await api('/screenings?view=all').catch(err => {
                if (err.status === 401) throw err;
                return [];
            });
            const reports = (Array.isArray(screenings) ? screenings : []).filter(
                item => item.report && item.order?.study_instance_uid === row.study_instance_uid,
            );
            const items = await Promise.all(
                siblings
                    .filter(sibling => sibling.kind !== 'REPORT')
                    .map(async sibling => {
                        const item = { row: sibling };
                        if (!sibling.file_present) return item;
                        const [tags, preview] = await Promise.allSettled([
                            api(`/captures/${pathId(sibling.id)}/tags`),
                            blob(`/captures/${pathId(sibling.id)}/preview`),
                        ]);
                        if (tags.status === 'fulfilled') item.tags = tags.value;
                        if (preview.status === 'fulfilled') item.preview = preview.value.blob;
                        const failures = [tags, preview].filter(
                            result => result.status === 'rejected',
                        );
                        const lost = failures.find(result => isUnreachable(result.reason));
                        if (lost) throw lost.reason;
                        if (failures.some(result => result.reason.status === 401))
                            throw new ApiError('Sign in again', 401);
                        item.missing = failures.some(result => result.reason.status === 404);
                        if (failures.length && !item.missing)
                            item.error = failures.map(result => result.reason.message).join(' · ');
                        return item;
                    }),
            );
            if (version !== routeVersion) return '';
            for (const item of items)
                if (item.preview && !item.missing) {
                    item.url = objectUrl(item.preview);
                    delete item.preview;
                }
            study = {
                id,
                row,
                items,
                reports,
                store: config.config.store.called_ae,
                eye: items.some(item => item.tags?.image_laterality === 'R')
                    ? 'R'
                    : items.some(item => item.tags?.image_laterality === 'L')
                      ? 'L'
                      : '',
            };
        }
        const first = study.items.find(item => item.tags && !item.missing)?.tags;
        const row = study.row,
            eyes = [
                ['R', 'Right eye'],
                ['L', 'Left eye'],
            ];
        const selected = study.items.filter(
            item => item.tags?.image_laterality === study.eye || !item.tags || item.missing,
        );
        const delivery = row.sent_at
            ? `Sent ${time(row.sent_at)} to ${study.store} · ${row.attempts} attempt(s) · ${duration(queueSeconds(row))} in queue`
            : row.status;
        return `<div class="crumbs"><a href="#/captures">Captures</a> › <b>${esc(row.accession_number)}</b></div><section class="head"><h1>${esc(personName(first?.patient_name) || 'Capture files')}</h1><div class="meta"><span>${esc(first?.patient_id || '—')}</span><span>${esc(date(row.created_at))}</span><span>${esc(study.items.length)} captures</span></div><div class="delivery">${esc(delivery)}</div></section>
      <nav class="tabs" aria-label="Eye">${eyes.map(([eye, label]) => `<button data-action="eye" data-eye="${esc(eye)}" class="${esc(eye === study.eye ? 'on' : '')}" aria-pressed="${esc(eye === study.eye)}">${esc(label)}<small>${esc(study.items.filter(item => item.tags?.image_laterality === eye && !item.missing).length)}</small></button>`).join('')}</nav>
      ${selected.map(captureBlock).join('')}${selected.length ? '' : '<p class="none">No captures for this eye.</p>'}${study.reports.map(reportBlock).join('')}`;
    };

    document.addEventListener('submit', async event => {
        if (event.target.id !== 'signin') return;
        event.preventDefault();
        const form = event.target,
            button = form.querySelector('button');
        button.disabled = true;
        try {
            const fields = new FormData(form);
            const response = await send('/signin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    email: fields.get('email'),
                    password: fields.get('password'),
                }),
                cache: 'no-store',
            });
            if (!response.ok)
                throw new ApiError(
                    response.status === 401 ? 'Invalid email or password' : 'Sign in failed',
                    response.status,
                );
            sessionVersion++;
            session.save((await readJson(response)).data);
            sessionStorage.setItem('signed_in_at', new Date().toISOString());
            void render();
        } catch (err) {
            // Not answering: the banner says so and retries; what was typed stays.
            form.querySelector('.error').textContent = isUnreachable(err) ? NOT_DONE : err.message;
            if (isUnreachable(err)) reconnect.lost();
            button.disabled = false;
        }
    });
    document.addEventListener('click', async event => {
        const button = event.target.closest('[data-action]');
        if (!button) return;
        event.preventDefault();
        const action = button.dataset.action,
            version = routeVersion;
        button.disabled = true;
        let inspectionOperation;
        try {
            if (action === 'signout') {
                session.clear();
                routeVersion++;
                signin();
                return;
            }
            if (action === 'sync') {
                const result = await api('/captures/sync', { method: 'POST' });
                if (version !== routeVersion) return;
                notice = `${result.sent} sent, ${result.failed} failed`;
            }
            if (action === 'retry')
                await api(`/captures/${pathId(button.dataset.id)}/retry`, { method: 'POST' });
            if (action === 'release') {
                const reason = button.closest('tr')?.querySelector('select')?.value;
                if (!reason) notice = 'Choose a reason, then release.';
                else if (
                    confirm(
                        `Release the screening for ${button.dataset.accession}? Images already delivered stay in PACS, and the order returns to Patients to Screen.`,
                    )
                ) {
                    await api(`/screenings/${pathId(button.dataset.id)}/release`, {
                        method: 'POST',
                        body: JSON.stringify({ reason }),
                    });
                    if (version !== routeVersion) return;
                    notice = `Released ${button.dataset.accession}. The order is back on Patients to Screen.`;
                } else return;
            }
            if (action === 'worklist-support') {
                await download('/diagnostics/worklist/support');
                return;
            }
            if (action === 'worklist-inspection-clear') {
                clearInspection();
                return;
            }
            if (action === 'worklist-inspect') {
                clearInspection('Querying the hospital for incoming records…');
                const inspection = inspectionVersion,
                    auth = sessionVersion;
                inspectionOperation = inspection;
                const result = await api('/diagnostics/worklist/inspect', { method: 'POST' });
                if (
                    version !== routeVersion ||
                    auth !== sessionVersion ||
                    inspection !== inspectionVersion ||
                    !session.get('token')
                )
                    return;
                document.getElementById('worklist-result').innerHTML = explanation(result.check);
                document.getElementById('incoming-worklist-records').innerHTML =
                    incomingRecords(result);
                inspectionTimer = setTimeout(
                    () =>
                        clearInspection(
                            'Records cleared after five minutes. Run another inspection to view current records.',
                        ),
                    5 * 60 * 1000,
                );
                return;
            }
            if (action === 'worklist-detail') {
                clearInspection();
                const operation = inspectionVersion;
                const report = await api('/diagnostics/worklist');
                if (version === routeVersion && operation === inspectionVersion)
                    document.getElementById('worklist-result').innerHTML = explanation(
                        report.checks.find(check => check.id === button.dataset.id),
                    );
                return;
            }
            if (
                action === 'worklist-check' ||
                action === 'worklist-preview' ||
                action === 'worklist-vision-preview'
            ) {
                clearInspection();
                const operation = inspectionVersion;
                const form = document.getElementById('worklist-filters');
                const visionForm = document.getElementById('worklist-vision');
                const preview = action !== 'worklist-check';
                const withVision = action === 'worklist-vision-preview';
                if (preview && !form.reportValidity()) return;
                if (withVision && !visionForm.reportValidity()) return;
                const target = document.getElementById('worklist-result');
                target.innerHTML = '<p role="status">Checking the hospital worklist…</p>';
                const check = await api(`/diagnostics/worklist/${preview ? 'preview' : 'check'}`, {
                    method: 'POST',
                    ...(preview
                        ? {
                              body: JSON.stringify({
                                  ...formFilters(form),
                                  ...(withVision ? { vision: formVision(visionForm) } : {}),
                              }),
                          }
                        : {}),
                });
                if (version === routeVersion && operation === inspectionVersion)
                    target.innerHTML = explanation(check);
                return;
            }
            if (action === 'worklist-reset') {
                if (
                    !confirm(
                        'Restore the filters from the config file loaded at startup? This affects every connected phone.',
                    )
                )
                    return;
                const form = document.getElementById('worklist-filters');
                await api('/diagnostics/worklist/settings/reset', {
                    method: 'POST',
                    body: JSON.stringify({ ...formFilters(form), revision: form.dataset.revision }),
                });
                if (version !== routeVersion) return;
                notice = 'Config-file filters restored. Refresh the phone.';
            }
            if (action === 'worklist-vision-reset') {
                if (
                    !confirm(
                        'Restore the vision fields from the config file loaded at startup? This affects every screening report.',
                    )
                )
                    return;
                const form = document.getElementById('worklist-vision');
                await api('/diagnostics/worklist/settings/vision/reset', {
                    method: 'POST',
                    body: JSON.stringify({ ...formVision(form), revision: form.dataset.revision }),
                });
                if (version !== routeVersion) return;
                notice = 'Config-file vision fields restored. Refresh the phone.';
            }
            if (action === 'archive') {
                await download(`/diagnostics/segments/${pathId(button.dataset.id)}/archive`);
                return;
            }
            if (action === 'dicom') {
                await download(`/captures/${pathId(button.dataset.id)}/dicom`);
                return;
            }
            if (action === 'report-pdf') {
                await download(`/screenings/${pathId(button.dataset.id)}/report/pdf`);
                return;
            }
            if (action === 'recording') {
                try {
                    await api('/diagnostics/recording', {
                        method: 'PUT',
                        body: JSON.stringify({ enabled: button.dataset.enabled === 'true' }),
                    });
                } catch (err) {
                    if (err.status !== 409) throw err;
                }
            }
            if (action === 'eye' && study) {
                study.eye = button.dataset.eye;
            }
            if (version === routeVersion) {
                clearInspection();
                await render(false);
            }
        } catch (err) {
            if (version !== routeVersion) return;
            if (action === 'worklist-inspect' && inspectionOperation !== inspectionVersion) return;
            if (action === 'worklist-inspect')
                clearInspection('Inspection did not finish. Retry after checking the error.');
            if (err.status === 401) signin();
            else {
                const p = document.createElement('p');
                p.className = 'error';
                p.setAttribute('role', 'alert');
                p.textContent = err.message;
                if (isUnreachable(err)) {
                    reconnect.lost();
                    // One note however often it is pressed; the banner says the rest.
                    root.querySelector('.not-done')?.remove();
                    p.className = 'error not-done';
                    p.textContent = NOT_DONE;
                }
                root.prepend(p);
            }
        } finally {
            button.disabled = false;
        }
    });
    window.addEventListener('hashchange', () => {
        void render();
    });
    window.addEventListener('pagehide', () => clearInspection());
    window.addEventListener('online', () => reconnect.retryNow());
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reconnect.retryNow();
    });
    send('/health', { cache: 'no-store' })
        .then(readJson)
        .then(value => {
            healthCache = value;
            account();
        })
        .catch(error => {
            // Signed out, nothing else asks the gateway, so say here that it is not answering.
            if (isUnreachable(error)) reconnect.lost();
        });
    void render();
})();
