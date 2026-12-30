import path from 'node:path';
export { TOTAL, selectWorks } from './filter.mjs';
export {
  parsePlatformJSON, joinPages, safeName, isDouyinURL, isMediaURL, parseWork, classifyResponse
} from '../shared/work-model.mjs';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
export function requireInside(root, target) {
  if (!inside(root, target)) throw new Error('文件路径超出媒体库目录');
  return path.resolve(target);
}
