// Only the detached comparison adds oracle receipts. Runtime evidence is
// entirely in the scheduled tables and normal read receipts.
import {capture} from './read-evidence-shadow.mjs';
import {recordPage as observe} from '../../server/backup-observations.mjs';
export {baselineForRead} from '../../server/backup-baseline.mjs';

export function recordPage(db,planId,event){
  capture(db,event);
  return observe(db,planId,event);
}
