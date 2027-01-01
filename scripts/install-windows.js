import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { buildWindows, smoke } from './build-windows.js';

const local = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
const mica = path.join(local, 'Mica');
const bin = path.join(mica, 'bin');
const exe = path.join(bin, 'mica.exe');

function safeDir(dir, create = true) {
  if (create) mkdirSync(dir, { recursive: true });
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) throw Error('Refusing to follow an installation junction: ' + dir);
}

function modifyUserPath(remove) {
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Read and write the unexpanded HKCU value (keep %VARIABLES%, original
  // RegistryValueKind and other entries intact). Never touch Machine PATH.
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    if ($null -eq $key) { throw 'User environment registry key not available.' }
    try {
      $raw = $key.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -eq $raw) { $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString; $raw = '' }
      else { $kind = $key.GetValueKind('Path') }
      if ($kind -notin @([Microsoft.Win32.RegistryValueKind]::String, [Microsoft.Win32.RegistryValueKind]::ExpandString)) {
        throw 'Unknown user PATH format.'
      }
      function Canonical([string]$item) {
        $item = [Environment]::ExpandEnvironmentVariables($item.Trim().Trim('"')).Replace('/', '\').TrimEnd('\')
        if ([IO.Path]::IsPathRooted($item)) { try { $item = [IO.Path]::GetFullPath($item).TrimEnd('\') } catch {} }
        return $item
      }
      $target = Canonical $request.bin
      $entries = $raw.Split(';')
      $new = New-Object 'System.Collections.Generic.List[string]'
      $seen = $false
      foreach ($entry in $entries) {
        if ((Canonical $entry) -ieq $target) {
          if (!$request.remove -and !$seen) { $new.Add($entry); $seen = $true }
        } else { $new.Add($entry) }
      }
      $next = $new -join ';'
      if (!$request.remove -and !$seen) {
        if ($next -and !$next.EndsWith(';')) { $next += ';' }
        $next += $request.bin
      }
      if ($next -cne $raw) {
        $key.SetValue('Path', $next, $kind)
        Write-Output 'User PATH updated.'
      } else { Write-Output 'User PATH already correct.' }
    } finally { $key.Dispose() }
    # Notify Explorer/terminal launchers for new processes. Existing shells
    # keep their current PATH; no process is killed or restarted.
    try {
      Add-Type -Namespace MicaInstall -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);
'@
      $result = [UIntPtr]::Zero
      [void][MicaInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$result)
    } catch { Write-Output 'Open a new terminal to refresh PATH.' }
  `;
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: Buffer.from(JSON.stringify({ bin, remove }), 'utf8').toString('base64'), stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true,
  });
}

function install() {
  if (process.platform !== 'win32') throw Error('Windows is required.');
  if (process.argv[2] === '--uninstall') {
    // Only the installed executable/PATH entry are removed. Accounts,
    // settings, conversations, usage records and undo data remain untouched.
    if (existsSync(mica)) safeDir(mica, false);
    if (existsSync(bin)) {
      safeDir(bin, false);
      if (existsSync(exe)) {
        const s = lstatSync(exe);
        if (!s.isFile() || s.isSymbolicLink()) throw Error('Unexpected installed executable.');
        rmSync(exe);
      }
    }
    modifyUserPath(true);
    console.log('Mica removed. User data retained.');
    return;
  }
  if (process.argv.length > 2) throw Error('Usage: install.cmd [--uninstall]');
  const built = buildWindows();
  safeDir(mica);
  safeDir(bin);
  if (existsSync(exe)) {
    const s = lstatSync(exe);
    if (!s.isFile() || s.isSymbolicLink()) throw Error('Unexpected installed executable.');
  }
  const stage = path.join(bin, 'mica-' + randomUUID() + '.exe');
  try {
    copyFileSync(built, stage, constants.COPYFILE_EXCL);
    // Verify the exact copied bits from a directory outside the source tree.
    smoke(stage, bin);
    renameSync(stage, exe);
  } finally { rmSync(stage, { force: true }); }
  modifyUserPath(false);
  console.log('Installed: ' + exe);
  console.log('Open a new PowerShell or CMD, cd to any project and type mica.');
}

try { install(); }
catch (e) {
  console.error('Install failed: ' + e.message);
  console.error('If an earlier mica.exe is running, close it before reinstalling.');
  process.exitCode = 1;
}
