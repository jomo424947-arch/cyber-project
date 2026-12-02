const fs = require('fs');
const path = require('path');
const os = require('os');

const isOfflineEdition = process.env.OFFLINE_EDITION === 'true';
const tempDir = path.join(
  os.tmpdir(),
  isOfflineEdition ? 'ccms-dist-offline-output' : 'ccms-dist-output'
);
const releaseDir = path.join(
  __dirname,
  isOfflineEdition ? '../release-offline' : '../release'
);

if (!fs.existsSync(releaseDir)) {
  fs.mkdirSync(releaseDir, { recursive: true });
}

if (fs.existsSync(tempDir)) {
  const files = fs.readdirSync(tempDir);
  for (const file of files) {
    if (file.endsWith('.exe') || file.endsWith('.blockmap') || file.endsWith('.yml') || file.endsWith('.yaml')) {
      const src = path.join(tempDir, file);
      const dest = path.join(releaseDir, file);
      try {
        fs.copyFileSync(src, dest);
        console.log(`✓ Copied ${file} -> ${isOfflineEdition ? 'release-offline/' : 'release/'}`);
      } catch (err) {
        console.warn(`Could not copy ${file}: ${err.message}`);
      }
    }
  }
}
