const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const vsix = process.argv[2];
if (!vsix) {
  console.error('Usage: npm run smoke:vsix -- /path/to/context-sync.vsix');
  process.exit(2);
}

const code = process.env.CONTEXTSYNC_CODE || 'code';
const executable = process.env.CONTEXTSYNC_CODE_EXECUTABLE || code;
const root = mkdtempSync(path.join(os.tmpdir(), 'contextsync-vsix-'));
const workspace = path.join(root, 'workspace');
const vault = path.join(root, 'vault');
const profile = path.join(root, 'profile');
const runner = path.join(root, 'runner');
const extensions = path.join(root, 'extensions');
const isolation = ['--user-data-dir', profile, '--extensions-dir', extensions];

function launch(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', timeout: 90_000, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`VS Code exited with ${result.signal ?? result.status}.`);
}

try {
  for (const dir of [workspace, vault, runner, path.join(profile, 'User')]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(vault, 'smoke.md'), '---\ntopic: Smoke test\n---\n## Summary\nUse reviewed test decisions.');
  writeFileSync(path.join(profile, 'User', 'settings.json'), JSON.stringify({
    'contextSync.syncFolder': vault,
    'telemetry.telemetryLevel': 'off',
    'workbench.startupEditor': 'none',
    'workbench.enableExperiments': false,
    'security.workspace.trust.enabled': false,
  }));
  // A separate development extension runs tests against the installed artifact.
  writeFileSync(path.join(runner, 'package.json'), JSON.stringify({
    name: 'contextsync-smoke-harness', publisher: 'local', version: '1.0.0', engines: { vscode: '^1.90.0' },
  }));
  const testPath = path.join(runner, 'smoke-extension-host.cjs');
  copyFileSync(path.join(__dirname, 'smoke-extension-host.cjs'), testPath);
  launch(code, [...isolation, '--install-extension', path.resolve(vsix)]);
  launch(executable, [
    workspace, ...isolation, '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu',
    `--extensionDevelopmentPath=${runner}`,
    `--extensionTestsPath=${testPath}`,
  ]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
