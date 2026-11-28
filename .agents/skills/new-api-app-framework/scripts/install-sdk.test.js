import { test, expect } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { downloadSDK } from './install-sdk.ts';

test('hosted downloads verify both packages and refuse a changed pinned release', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-installer-'));
  let changed = false;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const bytes = Buffer.from(changed ? 'changed' : 'archive');
    if (new URL(request.url).pathname.endsWith('manifest.json')) return Response.json({ schema_version: 1, version: '1.0.1', files: Object.fromEntries(['server', 'client'].map(kind => [kind, {
      path: `/sdk/releases/1.0.1/${kind}-sdk.tgz`, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    }])) });
    return new Response(bytes);
  } });
  try {
    const files = await downloadSDK(server.url.href, ['server', 'client'], dir);
    expect(files).toHaveLength(2);
    expect(await readFile(files[0], 'utf8')).toBe('archive');
    expect(await downloadSDK(server.url.href, ['server'], dir)).toEqual([files[0]]);
    changed = true;
    await expect(downloadSDK(server.url.href, ['server'], dir)).rejects.toThrow('pinned version');
    expect(await readFile(files[0], 'utf8')).toBe('archive');
  } finally { server.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test.each(['html', 'digest', 'size', 'path', 'redirect'])('installer rejects %s before writing a package', async failure => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-installer-'));
  const bytes = Buffer.from('archive');
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (new URL(request.url).pathname.endsWith('manifest.json')) {
      if (failure === 'html') return new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
      return Response.json({ schema_version: 1, version: '1.0.1', files: { server: {
        path: failure === 'path' ? 'https://untrusted.invalid/package.tgz' : '/sdk/releases/1.0.1/server-sdk.tgz',
        size: failure === 'size' ? bytes.length + 1 : bytes.length,
        sha256: failure === 'digest' ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
      } } });
    }
    if (failure === 'redirect') return Response.redirect('https://untrusted.invalid/package.tgz');
    return new Response(bytes);
  } });
  try {
    await expect(downloadSDK(server.url.href, ['server'], dir)).rejects.toThrow();
    await expect(readFile(join(dir, 'server-sdk-1.0.1.tgz'))).rejects.toThrow();
  } finally { server.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test('installer rejects remote plaintext and credentials before network access', async () => {
  await expect(downloadSDK('http://remote.invalid', ['server'])).rejects.toThrow('HTTPS');
  await expect(downloadSDK('https://user:password@remote.invalid', ['server'])).rejects.toThrow('credentials');
});
