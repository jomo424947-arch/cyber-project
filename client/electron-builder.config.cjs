const path = require('path');
const os = require('os');

const isOfflineEdition = process.env.OFFLINE_EDITION === 'true';
const tempOutputDir = path.join(
  os.tmpdir(),
  isOfflineEdition ? 'ccms-dist-offline-output' : 'ccms-dist-output'
);

module.exports = {
  appId: isOfflineEdition ? 'com.ccms.gaminglounge.offline' : 'com.ccms.gaminglounge',
  productName: isOfflineEdition ? 'CCMS Offline LAN' : 'CCMS',
  extraMetadata: {
    name: isOfflineEdition ? 'ccms-offline-lan' : 'ccms-client',
    version: require('./package.json').version,
  },
  electronVersion: '31.2.0',
  npmRebuild: false,
  asar: true,
  asarUnpack: [
    '**/node_modules/sql.js/**/*',
    '**/*.wasm',
  ],
  directories: {
    output: tempOutputDir,
    buildResources: 'build',
  },
  files: [
    'dist/**/*',
    '!dist/downloads/**/*',
    'electron/**/*',
    'build/**/*',
  ],
  // Offline Edition is completely isolated from GitHub Releases / Auto-Updater
  publish: isOfflineEdition
    ? null
    : [
        {
          provider: 'github',
          owner: 'jomo424947-arch',
          repo: 'cyber-project',
          releaseType: 'release',
        },
      ],
  win: {
    target: ['nsis'],
    icon: 'build/icon.ico',
  },
  nsis: {
    oneClick: false,
    // Offline Edition elevates cleanly during Setup so Windows Firewall LAN rules succeed automatically
    perMachine: isOfflineEdition,
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    include: 'build/installer.nsh',
    installerIcon: 'build/icon.ico',
    uninstallerIcon: 'build/icon.ico',
    installerHeaderIcon: 'build/icon.ico',
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: isOfflineEdition ? 'CCMS Offline LAN' : 'CCMS',
    artifactName: isOfflineEdition
      ? 'CCMS-Offline-LAN-Setup-${version}.${ext}'
      : 'CCMS-Setup-${version}.${ext}',
  },
};
