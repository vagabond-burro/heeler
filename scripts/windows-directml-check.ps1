# Checks that Heeler starts on a Windows whose DirectML.dll has no
# DMLCreateDevice1, the Windows 10 before version 2004,
# without needing such a machine. It builds a DirectML.dll that exports
# nothing of DirectML's, puts it beside the built executable, where the
# loader looks before System32, and starts the app.
#
# A build that imports DirectML the ordinary way is refused by the loader
# (STATUS_ENTRYPOINT_NOT_FOUND) before any of Heeler runs. A build that
# delay-loads it (apps/heeler-app/src-tauri/build.rs) never opens the DLL
# and starts as usual.
#
#   .\scripts\windows-directml-check.ps1              check target\release\heeler-desktop.exe
#   .\scripts\windows-directml-check.ps1 -Exe PATH    check another build
#   .\scripts\windows-directml-check.ps1 -Seconds 20  wait longer before calling it started
#
# Close Heeler first: a second copy may hand over to the first and leave.
# The app's window opens for a few seconds and is closed again. Needs
# rustc on the PATH, which the build already does. Exit code 0 is a pass,
# 1 a failure, 2 a check that could not be made.
# If Windows refuses to run scripts:
#   powershell -ExecutionPolicy Bypass -File scripts\windows-directml-check.ps1

[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Exe,
    [ValidateRange(1, 300)]
    [int]$Seconds = 10
)

$ErrorActionPreference = 'Stop'

function Fail([string]$Message, [int]$Code = 2) {
    [Console]::Error.WriteLine($Message)
    exit $Code
}

$repo = Split-Path -Parent $PSScriptRoot
if (-not $Exe) { $Exe = Join-Path $repo 'target\release\heeler-desktop.exe' }
if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { Fail "No $Exe. Build it first: python scripts\dist.py" }
$Exe = (Resolve-Path -LiteralPath $Exe).Path
$folder = Split-Path -Parent $Exe
$stub = Join-Path $folder 'DirectML.dll'
if (Test-Path -LiteralPath $stub) { Fail "$stub is already there. Move it away first: this check puts its own in that place." }
if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) { Fail 'rustc is not on the PATH.' }

# The stand-in: a DLL of the right name with one export, none of DirectML's.
$work = Join-Path ([System.IO.Path]::GetTempPath()) ("heeler-directml-check-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$source = Join-Path $work 'stub.rs'
Set-Content -LiteralPath $source -Encoding ASCII -Value @'
#[no_mangle]
pub extern "C" fn heeler_directml_stand_in() {}
'@
$built = Join-Path $work 'DirectML.dll'
& rustc --crate-type cdylib --crate-name directml_stand_in -o $built $source
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $built)) {
    Remove-Item -LiteralPath $work -Recurse -Force
    Fail 'rustc did not build the stand-in DLL.'
}

# Without this the loader's refusal is a dialog that holds the process
# open until someone answers it. The mode is inherited by a process
# started directly (no shell), which then exits with the status instead.
Add-Type -Namespace HeelerCheck -Name Native -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern uint SetErrorMode(uint mode);
'@
$SEM_FAILCRITICALERRORS = 0x0001
$SEM_NOGPFAULTERRORBOX = 0x0002
$ENTRYPOINT_NOT_FOUND = [int]0xC0000139

$result = 2
$process = $null
try {
    Copy-Item -LiteralPath $built -Destination $stub
    $previous = [HeelerCheck.Native]::SetErrorMode($SEM_FAILCRITICALERRORS -bor $SEM_NOGPFAULTERRORBOX)
    try {
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $Exe
        $info.WorkingDirectory = $folder
        $info.UseShellExecute = $false
        $process = [System.Diagnostics.Process]::Start($info)
    } finally {
        [HeelerCheck.Native]::SetErrorMode($previous) | Out-Null
    }

    if ($process.WaitForExit($Seconds * 1000)) {
        $code = $process.ExitCode
        if ($code -eq $ENTRYPOINT_NOT_FOUND) {
            Write-Output 'FAIL: the loader refused the process (0xC0000139, entry point not found).'
            Write-Output '      This build imports DirectML.dll at startup and will not start on a Windows 10 before version 2004.'
            $result = 1
        } else {
            Write-Output ("UNSURE: the app left within $Seconds s with exit code 0x{0:X8}." -f $code)
            Write-Output '        That is not the loader refusing DirectML. Is another Heeler running? Close it and run this again.'
            $result = 2
        }
    } else {
        Write-Output "PASS: the app started beside a DirectML.dll with no DMLCreateDevice1 and was still running after $Seconds s."
        $result = 0
    }
} finally {
    if ($process -and -not $process.HasExited) {
        # Ask the window to close, as a person would, before insisting.
        $process.CloseMainWindow() | Out-Null
        if (-not $process.WaitForExit(10000)) {
            $process.Kill()
            $process.WaitForExit()
        }
    }
    # The DLL can stay locked for a moment after the process goes.
    for ($try = 0; $try -lt 20 -and (Test-Path -LiteralPath $stub); $try++) {
        try { Remove-Item -LiteralPath $stub -Force } catch { Start-Sleep -Milliseconds 250 }
    }
    if (Test-Path -LiteralPath $stub) {
        [Console]::Error.WriteLine("Could not remove $stub. Delete it by hand before building or running Heeler from there.")
    }
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
exit $result
