#!/usr/bin/env node
/**
 * ABI guard — verify better-sqlite3's compiled native module matches
 * the current Node.js runtime ABI. Exits non-zero with the exact
 * rebuild command when there's a mismatch.
 *
 * Used as a pretest script and npm start pre-check.
 */

try {
  require('better-sqlite3');
  // If require succeeds, ABI matches
  process.exit(0);
} catch (err) {
  if (err.message && err.message.includes('NODE_MODULE_VERSION')) {
    console.error(
      '\n[OpenLoops] better-sqlite3 ABI mismatch detected.\n' +
      'The native module was compiled for a different Node.js version.\n\n' +
      'Fix: npx node-gyp rebuild --directory=node_modules/better-sqlite3\n' +
      'Or:  npm rebuild better-sqlite3\n'
    );
    process.exit(1);
  }
  // Other errors (missing module, etc)
  console.error('[OpenLoops] Failed to load better-sqlite3:', err.message);
  process.exit(1);
}
