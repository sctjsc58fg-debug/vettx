// Cross-platform replacement for `cp` in the build script (works on Windows hosts too).
import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync('dist/utils', { recursive: true });
copyFileSync('src/utils/poolMath.mjs', 'dist/utils/poolMath.mjs');
copyFileSync('src/utils/poolMath.d.mts', 'dist/utils/poolMath.d.mts');
copyFileSync('src/utils/xrpWallet.mjs', 'dist/utils/xrpWallet.mjs');
copyFileSync('src/utils/xrpWallet.d.mts', 'dist/utils/xrpWallet.d.mts');
