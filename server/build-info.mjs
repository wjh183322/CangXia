import {serverIdentity} from '../shared/server-identity.mjs';
import {readFileSync} from 'node:fs';
export const nasVersion=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version;
export const deploymentImage = 'ghcr.io/wjh183322/cangxia-server:latest';
export function validateBuild(sourceRevision, version=nasVersion) {
  if (!/^[0-9a-f]{40}$/.test(sourceRevision)) throw Error('Expected a complete source revision.');
  return {sourceRevision, version, protocolVersion:serverIdentity.protocolVersion};
}
