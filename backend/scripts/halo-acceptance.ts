import { execFileSync } from 'node:child_process';
import { constants, publicEncrypt, randomBytes, randomUUID } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createHaloImportPublisher } from '../src/services/resource/haloImportPublisher.js';
import { confirmPersistedAdScan, createPersistedAdScan } from '../src/services/resource/adScanPersistenceService.js';
import { replaceManualShares } from '../src/services/resource/manualShare.js';
import { createHaloPublishEvent, listHaloPublishOutbox, processOneHaloPublishEvent } from '../src/services/resource/haloPublishOutbox.js';
import { startHaloPublishWorker } from '../src/services/resource/haloPublishWorker.js';
import { pool } from '../src/db/index.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { verifyDistributionFixture } from './distribution-fixture.js';
import { composeVideo } from '../src/services/media/videoComposer.js';

const jar = fileURLToPath(new URL('../../../halo-plugin-resource-download/build/libs/plugin-resource-download-0.1.0.jar', import.meta.url));
const image = 'halo-fork:2.28.0-snapshot';
const name = `tgvault-halo-smoke-${randomUUID()}`;

function docker(...args: string[]) {
    return execFileSync('docker', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
}

async function setup(origin: string, password: string) {
    const endpoint = `${origin}/system/setup`;
    for (let attempt = 0; attempt < 60; attempt++) {
        const page = await fetch(endpoint, { headers: { Accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(3000) }).catch(() => null);
        if (page?.ok) {
            const html = await page.text();
            const body = new URLSearchParams({ username: 'smoke-admin', password,
                email: 'admin@example.invalid', siteTitle: 'Halo isolated test', language: 'en', externalUrl: origin });
            const csrf = html.match(/name="_csrf"[^>]*value="([^"]+)"/);
            if (csrf) body.set('_csrf', csrf[1]);
            const cookie = page.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
            const result = await fetch(endpoint, { method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(30_000),
                headers: { Accept: 'application/json', Cookie: cookie } });
            console.log(`H2 setup HTTP ${result.status}`);
            if (result.status !== 204) throw new Error('Halo first-run setup did not complete');
            return;
        }
        await page?.body?.cancel();
        await delay(1000);
    }
    throw new Error('Halo setup page unavailable');
}

async function issueTestPat(origin: string, password: string): Promise<string> {
    const login = `${origin}/login`;
    const cookies = new Map<string, string>();
    function cookieHeader(response: Response) {
        for (const entry of response.headers.getSetCookie()) {
            const cookie = entry.split(';')[0];
            cookies.set(cookie.slice(0, cookie.indexOf('=')), cookie);
        }
        return [...cookies.values()].join('; ');
    }
    const page = await fetch(login, { redirect: 'manual', headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(5000) });
    const html = await page.text();
    const publicKey = html.match(/const publicKey\s*=\s*("[^"\n]+")/);
    if (!publicKey) throw new Error(`Missing local sign-in form, HTTP ${page.status}`);
    const key: string = JSON.parse(publicKey[1]);
    const encrypted = publicEncrypt({ key: key.includes('BEGIN') ? key : `-----BEGIN PUBLIC KEY-----\n${key}\n-----END PUBLIC KEY-----`,
        padding: constants.RSA_PKCS1_PADDING }, Buffer.from(password));
    const body = new URLSearchParams({ username: 'smoke-admin', password: encrypted.toString('base64') });
    const csrf = html.match(/name="_csrf"[^>]*value="([^"]+)"/);
    if (csrf) body.set('_csrf', csrf[1]);
    const signedIn = await fetch(login, { method: 'POST', redirect: 'manual', body, signal: AbortSignal.timeout(5000),
        headers: { Cookie: cookieHeader(page), Accept: 'text/html' } });
    if (signedIn.headers.get('location')?.includes('error') || ![302, 303].includes(signedIn.status)) {
        throw new Error(`Test account sign-in failed, HTTP ${signedIn.status}`);
    }
    const response = await fetch(`${origin}/apis/uc.api.security.halo.run/v1alpha1/personalaccesstokens`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
        headers: { Cookie: cookieHeader(signedIn), Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'PersonalAccessToken', apiVersion: 'security.halo.run/v1alpha1',
            metadata: { generateName: 'pat-', name: '' }, spec: { name: 'smoke', description: 'Disposable H2 test',
                roles: ['super-role'], expiresAt: new Date(Date.now() + 300_000).toISOString() } }),
    });
    console.log(`Isolated Halo PAT request HTTP ${response.status}`);
    if (!response.ok) throw new Error('Test PAT was not issued');
    const result = await response.json() as { metadata?: { annotations?: Record<string, string> } };
    const pat = result.metadata?.annotations?.['security.halo.run/access-token'];
    if (!pat) throw new Error('Test PAT missing from Halo response');
    return pat;
}

async function videoFixture() {
    const workspaceDirectory = await mkdtemp('/tmp/halo-video-');
    const outputDirectory = `${workspaceDirectory}/output`;
    await mkdir(outputDirectory);
    for (const [name, seconds] of [['blue', 2], ['red', 1]]) {
        execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-n', '-f', 'lavfi', '-i',
            `color=c=${name}:s=320x180:r=24:d=${seconds}`, '-c:v', 'libx264', `${workspaceDirectory}/${name}.mp4`],
        { timeout: 30_000, windowsHide: true });
    }
    const result = await composeVideo({ workspaceDirectory, outputDirectory, taskId: randomUUID(),
        sourcePath: `${workspaceDirectory}/blue.mp4`, ads: [{ path: `${workspaceDirectory}/red.mp4`, insertAtSeconds: 1 }] });
    if (Math.abs(result.probe.durationSeconds - 3) > 0.15) throw new Error('Unexpected video duration');
    console.log('FFmpeg output verified', result.probe.durationSeconds, 'seconds');
    return readFile(result.outputPath);
}

async function verify(origin: string, token: string, platformToken: string) {
    subscribe('undici:request:headers', event => {
        const { response } = event as { response: { statusCode: number; headers: Buffer[] } };
        const index = response.headers.findIndex(header => header.toString().toLowerCase() === 'location');
        const location = index < 0 ? '' : response.headers[index + 1].toString();
        const page = location.match(/(?:^|\/)(login|system\/setup)(?:[?#]|$)/)?.[1];
        console.log(`Halo HTTP ${response.statusCode}${page ? ` redirect to /${page}` : ''}`);
    });
    const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken: () => token, readPlatformToken: () => platformToken });
    await migrateDatabase(pool, { assets: new URL('file:///app/dist/') });
    const plan = await verifyDistributionFixture(await videoFixture());
    const event = await createHaloPublishEvent(plan.candidateId);
    const worker = startHaloPublishWorker(publisher);
    try {
        const deadline = Date.now() + 25_000;
        while (true) {
            const [receipt] = await listHaloPublishOutbox({ candidateIds: [plan.candidateId], limit: 1, offset: 0 });
            if (receipt.state === 'succeeded') break;
            if (Date.now() >= deadline || ['dead', 'superseded'].includes(receipt.state)) {
                throw new Error(`Outbox publish failed: ${receipt.last_error_code ?? receipt.state}`);
            }
            await delay(100);
        }
    } finally {
        await worker.stop();
    }
    const replay = await createHaloPublishEvent(plan.candidateId);
    if (replay.id !== event.id || replay.state !== 'succeeded' || await processOneHaloPublishEvent(publisher) !== 'empty') {
        throw new Error('Duplicate outbox delivery');
    }
    const repeated = await publisher.publish(event.payload, event.idempotency_key);
    if (replay.result?.resourceName !== repeated.resourceName) throw new Error('Halo identity changed on replay');
    const detail = await fetch(`${origin}/apis/api.resource.halo.run/v1alpha1/resources/${repeated.resourceName}`,
        { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    if (!detail.ok) throw new Error(`Resource read HTTP ${detail.status}`);
    const resource = await detail.json() as { sources: { type: string; url?: string }[] };
    if (resource.sources.map(source => source.type).sort().join(',') !== 'BAIDU,QUARK' || resource.sources.some(source => source.url)) {
        throw new Error('Unexpected public source metadata');
    }
    console.log('Halo dual-source publish, replay and public metadata verified');
    const scan = await createPersistedAdScan({ assetSetId: event.asset_set_id, policySnapshot: {
        rules: [{ id: 'promo', mode: 'contains', value: 'promo', action: 'REVIEW' }],
        allowlist: [], allowedExtensions: [], maxDepth: 2,
    } });
    const clean = await confirmPersistedAdScan({ taskId: scan.processingTaskId, scanVersion: scan.scanVersion,
        selectedAssetIds: [], action: 'KEEP_ALL' });
    const { rows: [candidate] } = await pool.query('SELECT xmin::text AS revision FROM resource_candidates WHERE id=$1', [plan.candidateId]);
    await replaceManualShares({ candidateId: plan.candidateId, assetSetId: clean.outputAssetSetId,
        expectedReviewVersion: candidate.revision, expectedRevision: null, confirmed: true,
        shares: [{ url: 'https://pan.baidu.com/s/isolatedFixtureOnly?pwd=abcd' }] });
    const updated = await createHaloPublishEvent(plan.candidateId);
    if (updated.id === event.id || await processOneHaloPublishEvent(publisher) !== 'succeeded') {
        throw new Error('Manual share replacement was not delivered');
    }
    const after = await fetch(detail.url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    const metadata = await after.json() as { sources: { type: string; url?: string; extractionCode?: string }[] };
    if (!after.ok || metadata.sources.length !== 1 || metadata.sources[0].type !== 'BAIDU'
        || metadata.sources[0].url || metadata.sources[0].extractionCode) throw new Error('Manual link update or redaction failed');
    console.log('Halo manual share replacement and public redaction verified');
}

declare const HALO_ISOLATED_CLIENT: boolean;

async function isolatedRun() {
    const token = randomBytes(32).toString('hex');
    const { buildSync } = await import('esbuild');
    const bundle = buildSync({ entryPoints: [fileURLToPath(import.meta.url)], bundle: true, packages: 'external',
        platform: 'node', format: 'esm', write: false, define: { HALO_ISOLATED_CLIENT: 'true' } });
    const manifest = execFileSync('tar', ['-xOf', jar, 'plugin.yaml'], { encoding: 'utf8', windowsHide: true });
    const seed = `${manifest}
---
apiVersion: v1alpha1
kind: Secret
metadata:
  name: resource-download-import-credential
type: Opaque
stringData:
  token: "${token}"
---
apiVersion: v1alpha1
kind: ConfigMap
metadata:
  name: resource-download-config
data:
  import: '{"credentialSecretName":"resource-download-import-credential"}'
`;
    const containerId = docker('create', '--pull=never', '--name', name, '--network', 'none', '--entrypoint', 'sh',
        '--mount', `type=bind,source=${jar},target=/tmp/smoke/plugins/resource-download-0.1.0.jar,readonly`,
        '-e', 'HALO_WORK_DIR=/tmp/smoke', '-e', 'SPRING_R2DBC_URL=r2dbc:h2:mem:///smoke?MODE=MySQL&DB_CLOSE_DELAY=-1',
        image, '-c', 'while [ ! -f /dev/shm/ready ]; do sleep 0.2; done; exec java -jar application.jar --halo.initial-extension-locations=file:/dev/shm/seed.yaml');
    try {
        docker('start', containerId);
        execFileSync('docker', ['exec', '-i', containerId, 'sh', '-c', 'umask 077; cat > /dev/shm/seed.yaml && touch /dev/shm/ready'], { input: seed });
        const postgresId = docker('run', '-d', '--pull=never', '--name', `${name}-db`, '--network', `container:${containerId}`,
            '-e', 'POSTGRES_USER=acceptance', '-e', 'POSTGRES_PASSWORD=local-acceptance-only', 'postgres:16-alpine');
        try {
            const clientId = docker('create', '--pull=never', '--name', `${name}-client`, '--network', `container:${containerId}`,
                '-e', 'DATABASE_URL=postgresql://acceptance:local-acceptance-only@127.0.0.1:5432/acceptance', '-e', 'UPLOAD_DIR=/data/uploads',
                '-i', '--entrypoint', 'node', 'tg-vault-acceptance-backend:local', '--input-type=module', '-');
            try {
                execFileSync('docker', ['start', '-ai', clientId], { input: `const fixtureToken = '${token}';\n${bundle.outputFiles[0].text}`,
                    stdio: ['pipe', 'inherit', 'inherit'], timeout: 120_000 });
            } finally {
                docker('rm', '-fv', clientId);
            }
        } finally {
            docker('rm', '-fv', postgresId);
        }
    } finally {
        docker('rm', '-fv', containerId);
    }
}

declare const fixtureToken: string;
if (typeof HALO_ISOLATED_CLIENT !== 'undefined' && HALO_ISOLATED_CLIENT) {
    const origin = 'http://127.0.0.1:8090';
    const password = `Test!${randomBytes(20).toString('hex')}`;
    await setup(origin, password);
    await delay(3000);
    try {
        await verify(origin, fixtureToken, await issueTestPat(origin, password));
    } finally {
        await pool.end();
    }
} else {
    await isolatedRun();
}
