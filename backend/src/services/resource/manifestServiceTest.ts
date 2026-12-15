import assert from 'node:assert/strict';
import test from 'node:test';
import { Readable } from 'node:stream';
import { buildManifest, hashStream, normalizeRelativePath, type ManifestEntry } from './manifestService.js';

const abc: ManifestEntry = {
    relativePath: 'example.txt', sizeBytes: 3, role: 'FILE',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};

test('stream hashing counts only the supplied byte ranges, regardless of chunk boundaries', async () => {
    const bytes = Buffer.from('!abc!');
    const expected = { sizeBytes: abc.sizeBytes, sha256: abc.sha256 };
    assert.deepEqual(await hashStream(Readable.from([bytes.subarray(1, 4)])), expected);
    assert.deepEqual(await hashStream(Readable.from([bytes.subarray(1, 2), bytes.subarray(2, 4)])), expected);
    assert.deepEqual(await hashStream(Readable.from([])), {
        sizeBytes: 0, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    });
});

test('failed, cancelled or text streams never return a partial digest', async () => {
    const controller = new AbortController();
    async function* cancelled() { yield Buffer.from('ab'); controller.abort(); }
    async function* failed() { yield Buffer.from('ab'); throw new Error('interrupted'); }
    await assert.rejects(hashStream(cancelled(), controller.signal), { name: 'AbortError' });
    await assert.rejects(hashStream(failed()), /interrupted/);
    await assert.rejects(hashStream(Readable.from(['abc'])), /binary/);
});

test('manifest v1 has a reproducible fingerprint independent of provider metadata and property order', () => {
    const fromProvider = { role: abc.role, sha256: abc.sha256.toUpperCase(), sizeBytes: 3, relativePath: 'example.txt', itemId: 'other' };
    const manifest = buildManifest([fromProvider]);
    assert.deepEqual(manifest, {
        manifestVersion: 1, entries: [abc], fileCount: 1, totalSizeBytes: 3,
        contentFingerprint: 'sha256:0cffe120d584ec4733a137b12645ab24ba4ea5aeeccd15cad5fd63a1bf72958a',
    });
    assert.deepEqual(buildManifest([abc]), manifest);
});

test('sorting uses canonical paths, not host locale or caller order', () => {
    const paths = ['中/a', 'a', 'Z/b', 'cafe\u0301\\a'];
    const entries = paths.map(relativePath => ({ ...abc, relativePath }));
    const manifest = buildManifest(entries);
    assert.deepEqual(manifest.entries.map(entry => entry.relativePath), ['Z/b', 'a', 'café/a', '中/a']);
    assert.deepEqual(buildManifest([...entries].reverse()), manifest);
    assert.deepEqual(entries.map(entry => entry.relativePath), paths);
    assert.equal(manifest.totalSizeBytes, 12);
});

test('file path, size, hash, role and membership contribute to identity', () => {
    const original = buildManifest([abc]).contentFingerprint;
    for (const change of [{ sizeBytes: 4 }, { relativePath: 'abc' }, { sha256: '0'.repeat(64) }, { role: 'COVER' }] as const) {
        assert.notEqual(buildManifest([{ ...abc, ...change }]).contentFingerprint, original);
    }
    assert.notEqual(buildManifest([abc, { ...abc, relativePath: 'second' }]).contentFingerprint, original);
});

test('invalid paths, duplicate files and file-directory conflicts fail before fingerprinting', () => {
    for (const path of ['', '.', '..', '/abs', 'C:\\abs', '\\\\host\\share', 'a/../b', 'a\\.\\b', 'a//b', 'a/',
        'a\0b', 'a\nb', 'a:b', 'a.', 'a ', 'a/CON.txt', 'NUL', 'a/com1', '\ud800', '界'.repeat(86), 'a/'.repeat(1024) + 'b']) {
        assert.throws(() => normalizeRelativePath(path), TypeError);
    }
    for (const paths of [['a', 'a'], ['a/b', 'A\\B'], ['é', 'e\u0301'], ['folder', 'Folder/file'], ['folder/a/b', 'FOLDER']]) {
        assert.throws(() => buildManifest(paths.map(relativePath => ({ ...abc, relativePath }))), /Duplicate|conflicts/);
    }
});

test('manifest rejects incomplete or ambiguous file metadata and unsafe byte totals', () => {
    assert.throws(() => buildManifest([]), /at least/);
    assert.throws(() => buildManifest(new Array<ManifestEntry>(1)), /Missing manifest entry/);
    for (const sizeBytes of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => buildManifest([{ ...abc, sizeBytes }]), RangeError);
    }
    assert.throws(() => buildManifest([abc, { ...abc, relativePath: 'other', sizeBytes: Number.MAX_SAFE_INTEGER }]), RangeError);
    for (const sha256 of ['', 'g'.repeat(64), '0'.repeat(63), `sha256:${abc.sha256}`]) {
        assert.throws(() => buildManifest([{ ...abc, sha256 }]), /SHA-256/);
    }
    assert.throws(() => buildManifest([{ ...abc, role: 'OTHER' } as unknown as ManifestEntry]), /role/);
});
