/**
 * Loop state re-export.
 *
 * Loop state CRUD functions live in schema.ts (alongside the table they operate on).
 * This module re-exports them under a dedicated import path for the Electron main
 * process, which organizes its imports by domain rather than by implementation file.
 */

export {
  getLoopState,
  setLoopState,
  getLoopStates,
  getLoopStatesBulk,
} from './schema.js';
