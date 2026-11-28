import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Download pinned packages from the gateway; never install unverified bytes. */
export async function downloadSDK(gateway: string, kinds: ('server' | 'client')[], output = 'vendor/new-api') {
  const base = new URL(gateway);
  assert(!base.username && !base.password && !base.search && !base.hash, 'Gateway URL must not contain credentials, query or fragment');
  assert(base.protocol === 'https:' || (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)), 'Gateway requires HTTPS or HTTP loopback');
  const manifestResponse = await fetch(base.href.replace(/\/$/, '') + '/sdk/manifest.json', { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  assert(manifestResponse.ok && manifestResponse.headers.get('content-type')?.includes('application/json'), 'Gateway does not serve an SDK manifest; deploy a gateway build with SDK assets first');
  const manifest = await manifestResponse.json();
  assert(manifest.schema_version === 1 && /^\d+\.\d+\.\d+$/.test(manifest.version), 'Unsupported SDK manifest');
  const packages: string[] = [];
  const downloads: { path: string; bytes: Uint8Array }[] = [];
  for (const kind of kinds) {
    const file = manifest.files?.[kind];
    const expected = `/sdk/releases/${manifest.version}/${kind}-sdk.tgz`;
    assert(file?.path === expected && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.size) && file.size > 0 && file.size <= 20 * 1024 * 1024, 'Invalid SDK asset entry');
    const url = new URL(base.href.replace(/\/$/, '') + expected);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    assert(response.ok, `SDK download failed: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert(bytes.length === file.size && createHash('sha256').update(bytes).digest('hex') === file.sha256, 'SDK package checksum mismatch');
    const path = resolve(output, `${kind}-sdk-${manifest.version}.tgz`);
    let existing: Buffer | undefined;
    try { existing = await readFile(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    assert(!existing || existing.equals(bytes), 'Refusing to overwrite a different package at a pinned version');
    downloads.push({ path, bytes }); packages.push(path);
  }
  await mkdir(output, { recursive: true });
  for (const { path, bytes } of downloads) await writeFile(path, bytes);
  return packages;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { gateway: { type: 'string' }, kind: { type: 'string', default: 'both' } }, strict: true });
  const gateway = values.gateway ?? process.env.GATEWAY_BASE_URL ?? process.env.NEXT_PUBLIC_GATEWAY_BASE_URL;
  assert(gateway, 'Pass --gateway https://YOUR-GATEWAY or set GATEWAY_BASE_URL');
  assert(['server', 'client', 'both'].includes(values.kind!), '--kind must be server, client or both');
  const kinds = values.kind === 'both' ? ['server', 'client'] as const : [values.kind as 'server' | 'client'];
  const packages = await downloadSDK(gateway, [...kinds]);
  const child = spawnSync('bun', ['add', ...packages.map(path => './' + relative(process.cwd(), path).replaceAll('\\', '/')), '--ignore-scripts'], { stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
