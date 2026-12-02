import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {serverIdentity} from '../shared/server-identity.mjs';
import {nasVersion} from '../server/build-info.mjs';

export async function verifyReleaseFiles(directory, revision, windowsVersion, serverVersion) {
  const candidate = JSON.parse(await readFile(path.join(directory, 'candidate.json'), 'utf8'));
  assert.equal(candidate.sourceRevision, revision);
  assert.equal(candidate.protocolVersion, serverIdentity.protocolVersion);
  assert.equal(candidate.version, windowsVersion);
  const names = [
    `CangXia-Server-${windowsVersion}-Setup-x64.exe`,
    `CangXia-Server-${windowsVersion}-Windows-x64.exe`,
    `CangXia-Server-${serverVersion}-NAS.zip`
  ];
  assert.deepEqual(Object.keys(candidate.files).sort(), [...names].sort());
  for (const name of names) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(path.join(directory, name))) hash.update(bytes);
    assert.equal(hash.digest('hex'), candidate.files[name], 'Release file checksum mismatch: ' + name);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyReleaseFiles(process.argv[2], process.env.GITHUB_SHA, serverIdentity.version, nasVersion);
}
