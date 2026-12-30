#Requires -Version 5.1
<#
.SYNOPSIS
  Reproducible isolated runner for Plume's real system-clipboard and NSIS installer tests.

.DESCRIPTION
  NEVER runs real clipboard or NSIS tests in your current interactive desktop session.
  Normal `cargo test` and `tests/e2e-live.mjs` are ALSO safe to run on a host desktop:
  real clipboard and NSIS install tests only live inside this isolated entry point.

  Mode 1 — Windows Sandbox VM (one-click, fully isolated clipboard + HKCU):
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-isolated-native-tests.ps1 -WindowsSandbox
    Requires Windows Sandbox feature (Containers-DisposableClientVM).
    The generated .wsb explicitly sets <ClipboardRedirection>Disable</ClipboardRedirection> so the
    VM clipboard is never redirected to or shared with the host clipboard.

  Mode 2 — Separate logged-in Windows user session (Switch User / RDP session / separate VM):
    After logging in (via Switch User or RDP) to a DIFFERENT Windows user account on this machine
    or inside a VM, open PowerShell IN THAT SESSION and run:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-isolated-native-tests.ps1 -SeparateSession
    Isolation proof for Mode 2:
      - Current process user SID != host console session user SID AND != every forbidden user SID
        (same-account sessions are REJECTED because they share HKCU / HKEY_USERS\<SID>).
      - Current kernel SessionId != every forbidden / host interactive SessionId.
      - Kernel WTS session table proves our SessionId belongs to OUR user SID (blocks processes spawned
        via CreateProcessWithLogonW inside the host session — those would share the host WinSta0 clipboard!).

  Why no CreateProcessWithLogonW spawn from the host desktop?
    CreateProcessWithLogonW starts a child in the CALLER's SessionId and inherits the caller's WinSta0
    unless a different session window station exists — its clipboard is still the host desktop's
    clipboard. Therefore this runner ONLY uses Windows Sandbox or a genuinely separate SessionId.

  Rust tests: compiled on the host via `cargo test --no-run` and executed INSIDE the isolated session
  directly from the test executable (no Cargo toolchain needed inside the VM).
  Isolation gate failures in the Rust test PANIC (exit 101 / FAILED) — never skip-and-pass.
  #>
[CmdletBinding()]
param(
    [switch]$WindowsSandbox,
    [switch]$SeparateSession,
    [switch]$InsideSandbox,
    [switch]$InsideSeparateSession,
    [uint32[]]$ForbiddenSessionId = @(),
    [string[]]$ForbiddenUserSid = @(),
    [string]$SharedRepoDir,
    [string]$SharedWorkDir,
    [string]$OutputDir,
    [string]$ExpectedHostComputerName,
    [string]$Token,
    [string]$ManifestPath,
    [string]$WorkDir,
    [switch]$SelfTest
)

$ErrorActionPreference = "Stop"

function Write-Utf8NoBom {
    param([string]$Path, [string]$Content)
    [System.IO.File]::WriteAllText($Path, $Content, [System.Text.UTF8Encoding]::new($false))
}

function Get-RepoRoot {
    return (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}

function Invoke-NativeLines {
    param([string]$FilePath, [string[]]$Arguments)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & $FilePath @Arguments 2>&1
        $code = $LASTEXITCODE
        return @{ Lines = @($out | ForEach-Object { [string]$_ }); ExitCode = $code }
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Invoke-NativeQuiet {
    param([string]$FilePath, [string[]]$Arguments)
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $FilePath @Arguments 2>&1 | Out-Null
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Get-HelperExe {
    param([string]$BuildDir, [string]$RepoDir)
    New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null
    $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    if (-not (Test-Path -LiteralPath $csc)) { $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe" }
    if (-not (Test-Path -LiteralPath $csc)) { throw ".NET Framework csc.exe not found; cannot build SessionIsolationHelper." }
    $src = Join-Path $RepoDir "tests\tools\SessionIsolationHelper.cs"
    $out = Join-Path $BuildDir "SessionIsolationHelper.exe"
    $cscCode = Invoke-NativeQuiet -FilePath $csc -Arguments @("/nologo", "/target:exe", "/platform:x64", "/out:$out", "$src")
    if ($cscCode -ne 0 -or -not (Test-Path -LiteralPath $out)) { throw "Failed to compile SessionIsolationHelper.cs (exit $cscCode)" }
    return $out
}

function Get-SelfIdentity {
    param([string]$HelperExe)
    $raw = & $HelperExe
    return ($raw | ConvertFrom-Json)
}

function Get-WtsSessions {
    param([string]$HelperExe)
    $raw = & $HelperExe --sessions
    return @($raw | ConvertFrom-Json)
}

function Test-SidString {
    param([object]$Sid)
    if ($null -eq $Sid) { return $false }
    $s = ([string]$Sid).Trim()
    if ($s.Length -lt 10) { return $false }
    return ($s -match '^S-1-\d+(-\d+)+$')
}

function ConvertTo-SidText {
    param([object]$Sid)
    if (-not (Test-SidString $Sid)) { return $null }
    return ([string]$Sid).Trim().ToUpperInvariant()
}

function ConvertTo-UInt32Strict {
    param([object]$Value, [string]$FieldName)
    $n = [uint32]0
    if (-not [uint32]::TryParse(([string]$Value).Trim(), [ref]$n)) {
        throw "Isolation proof FAILED: $FieldName value '$Value' is not a valid uint32."
    }
    return $n
}

# A WTS session entry proves its logged-on account ONLY when both the WTS login user name is non-empty
# AND its SID was resolved from that login account (userSidSource == "wts-account-lookup").
# Process-enumeration SIDs (e.g. a "wts-other-process-sid" source / WTSEnumerateProcessesW pUserSid)
# only describe individual processes and never prove the session's logged-on user — fail closed on them.
function Test-WtsAccountIdentity {
    param([object]$Entry)
    if ($null -eq $Entry) { return $false }
    $uname = [string]$Entry.userName
    if ([string]::IsNullOrWhiteSpace($uname)) { return $false }
    $src = [string]$Entry.userSidSource
    if ($src -ne "wts-account-lookup" -and $src -ne "wts-domain-account-lookup" -and $src -ne "wts-local-account-lookup") { return $false }
    if ($uname.Contains([char]92) -and $src -eq "wts-local-account-lookup") { return $false }
    return $true
}

# Pure, fail-closed computation of forbidden session IDs and forbidden user SIDs for separate-user mode.
# SID values are ALWAYS compared as canonical strings (never cast S-1-... to uint32).
# Any missing/unresolvable session identity (self SID, self WTS SID, or console session SID when console session exists) throws.
function Get-SeparateSessionIsolationInputs {
    param(
        [object[]]$Sessions,
        [int]$SelfSessionId,
        [string]$SelfUserSid,
        [int]$ConsoleSessionId,
        [object[]]$ExtraForbiddenSessionIds = @(),
        [string[]]$ExtraForbiddenUserSids = @()
    )
    $selfSidText = ConvertTo-SidText $SelfUserSid
    if (-not $selfSidText) { throw "Isolation proof FAILED: current process user SID is empty or malformed ('$SelfUserSid')." }
    if ($SelfSessionId -le 0) { throw "Isolation proof FAILED: current SessionId ($SelfSessionId) must be a non-zero interactive session." }
    $sessionArr = @($Sessions | Where-Object { $null -ne $_ })
    if ($sessionArr.Count -eq 0) { throw "Isolation proof FAILED: WTS session table is empty/unavailable." }

    $forbSessions = New-Object System.Collections.Generic.List[uint32]
    foreach ($fs in @($ExtraForbiddenSessionIds)) {
        if ($null -eq $fs -or ([string]$fs).Trim() -eq "") { continue }
        $n = ConvertTo-UInt32Strict $fs "ExtraForbiddenSessionIds"
        if ($n -eq 0) { throw "Isolation proof FAILED: ExtraForbiddenSessionIds cannot include Session 0 (services session)." }
        if (-not $forbSessions.Contains($n)) { $forbSessions.Add($n) }
    }

    # 1. Our own SessionId must be present in WTS table with a NON-EMPTY user SID equal to our process token SID.
    $selfEntries = @($sessionArr | Where-Object { $null -ne $_.sessionId -and ([int]$_.sessionId) -eq $SelfSessionId })
    if ($selfEntries.Count -eq 0) { throw "Isolation proof FAILED: current SessionId $SelfSessionId not found in WTS session table." }
    if ($selfEntries.Count -ne 1) { throw "Isolation proof FAILED: expected exactly one WTS session entry for current SessionId $SelfSessionId, got $($selfEntries.Count) (ambiguous session identity — fail closed)." }
    foreach ($se in $selfEntries) {
        if (-not (Test-WtsAccountIdentity $se)) { throw "Isolation proof FAILED: WTS session entry for current SessionId $SelfSessionId lacks a non-empty WTS login userName or exact 'wts-account-lookup' userSidSource (process-inferred SIDs never prove login identity — fail closed)." }
        $entrySid = ConvertTo-SidText $se.userSid
        if (-not $entrySid) { throw "Isolation proof FAILED: WTS session entry for current SessionId $SelfSessionId has an empty/unresolvable userSid — cannot confirm session identity (fail closed)." }
        if ($entrySid -ne $selfSidText) { throw "Isolation proof FAILED: WTS SessionId $SelfSessionId belongs to user SID $entrySid, not our process token SID $selfSidText." }
    }

    $forbUserSids = New-Object System.Collections.Generic.List[string]
    foreach ($u in @($ExtraForbiddenUserSids)) {
        if ($null -eq $u -or ([string]$u).Trim() -eq "") { continue }
        $us = ConvertTo-SidText $u
        if (-not $us) { throw "Isolation proof FAILED: ForbiddenUserSid entry '$u' is not a valid SID string." }
        if (-not $forbUserSids.Contains($us)) { $forbUserSids.Add($us) }
    }

    # 2. Console session cross-check: if a console session ID exists, its user SID MUST be known and DIFFERENT from ours.
    if ($ConsoleSessionId -gt 0) {
        if ($ConsoleSessionId -eq $SelfSessionId) {
            throw "Isolation proof FAILED: our SessionId $SelfSessionId IS the active physical console session (not an isolated separate session)."
        }
        if (-not $forbSessions.Contains([uint32]$ConsoleSessionId)) { $forbSessions.Add([uint32]$ConsoleSessionId) }
        $consoleEntries = @($sessionArr | Where-Object { $null -ne $_.sessionId -and ([int]$_.sessionId) -eq $ConsoleSessionId })
        foreach ($ce in $consoleEntries) {
            if (-not (Test-WtsAccountIdentity $ce)) { throw "Isolation proof FAILED: active console session $ConsoleSessionId lacks a non-empty WTS login userName or exact 'wts-account-lookup' userSidSource — cannot verify which account is logged on." }
            $consoleSid = ConvertTo-SidText $ce.userSid
            if (-not $consoleSid) { throw "Isolation proof FAILED: active console session $ConsoleSessionId has an empty/unresolvable userSid — cannot verify it belongs to a different user." }
            if ($consoleSid -eq $selfSidText) {
                throw "Isolation proof FAILED: current user SID $selfSidText matches active console session user SID (same user account shares HKCU). Log in as a DIFFERENT Windows user or use -WindowsSandbox."
            }
            if (-not $forbUserSids.Contains($consoleSid)) { $forbUserSids.Add($consoleSid) }
        }
    }

    # 3. All OTHER currently active interactive sessions (state 0 = WTSActive) are forbidden session IDs.
    foreach ($s in $sessionArr) {
        if ($null -eq $s.sessionId) { continue }
        $sidNum = ConvertTo-UInt32Strict $s.sessionId "session.sessionId"
        $st = 0
        [void][int]::TryParse(([string]$s.state), [ref]$st)
        if ($sidNum -ne [uint32]$SelfSessionId -and $st -eq 0) {
            if (-not $forbSessions.Contains($sidNum)) { $forbSessions.Add($sidNum) }
            if (Test-WtsAccountIdentity $s) {
                $otherUserSid = ConvertTo-SidText $s.userSid
                if ($otherUserSid -and $otherUserSid -ne $selfSidText -and -not $forbUserSids.Contains($otherUserSid)) {
                    $forbUserSids.Add($otherUserSid)
                }
            }
        }
    }

    if ($forbSessions.Count -eq 0) { throw "Isolation proof FAILED: no forbidden host SessionId identified." }
    if ($forbUserSids.Count -eq 0) {
        throw "Isolation proof FAILED: could not identify any different host/forbidden user SID (need a provably different user account from the interactive desktop, or use -WindowsSandbox)."
    }

    return [pscustomobject]@{
        forbiddenSessionIds = [uint32[]]$forbSessions.ToArray()
        forbiddenUserSids   = [string[]]$forbUserSids.ToArray()
        selfUserSid         = $selfSidText
        selfSessionId       = [uint32]$SelfSessionId
    }
}

function Get-NodeExe {
    $cands = @("D:\Program Files\nodejs\node.exe", "C:\Program Files\nodejs\node.exe", "C:\Program Files (x86)\nodejs\node.exe")
    foreach ($c in $cands) { if (Test-Path -LiteralPath $c) { return $c } }
    $cmd = Get-Command node.exe -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike "*Tuanjie Cowork*" } | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    throw "node.exe (standalone Node runtime) not found on host."
}

function New-PrebuiltTestBundle {
    param([string]$RepoDir, [string]$BundleDir)
    New-Item -ItemType Directory -Force -Path $BundleDir | Out-Null
    $cargo = (Get-Command cargo.exe -ErrorAction Stop).Source
    Write-Host "==> Compiling Rust test binary on host via cargo test --no-run..."
    $cargoRes = Invoke-NativeLines -FilePath $cargo -Arguments @("test", "--manifest-path", (Join-Path $RepoDir "src-tauri\Cargo.toml"), "--no-run", "--message-format=json")
    if ($cargoRes.ExitCode -ne 0) { throw "cargo test --no-run failed with exit $($cargoRes.ExitCode): " + ($cargoRes.Lines -join "`n").Substring(0, [Math]::Min(500, ($cargoRes.Lines -join "`n").Length)) }
    $jsonLines = $cargoRes.Lines
    $libTestExe = $null
    foreach ($line in $jsonLines) {
        try { $obj = $line | ConvertFrom-Json } catch { continue }
        if ($obj.reason -eq "compiler-artifact" -and $obj.target -and $obj.target.name -eq "plume_lib" -and $obj.profile -and $obj.profile.test -eq $true -and $obj.executable) {
            $libTestExe = $obj.executable
        }
    }
    if (-not $libTestExe -or -not (Test-Path -LiteralPath $libTestExe)) {
        throw "Could not locate compiled plume_lib test executable from cargo JSON output."
    }
    $ntDir = Join-Path $BundleDir "native-tests"
    New-Item -ItemType Directory -Force -Path $ntDir | Out-Null
    Copy-Item -LiteralPath $libTestExe -Destination (Join-Path $ntDir "plume_lib_tests.exe") -Force

    # Verify `--list` lists our exact ignored test name (listing never runs any test body).
    $listRes = Invoke-NativeLines -FilePath (Join-Path $ntDir "plume_lib_tests.exe") -Arguments @("--list")
    $listOut = $listRes.Lines -join "`n"
    if ($listRes.ExitCode -ne 0 -or $listOut -notlike "*ops::clipboard::tests::isolated_session_clipboard_roundtrip_uses_real_window_owner_and_sets_drop_effect*") {
        throw "Prebuilt test binary --list did not contain expected isolated clipboard test name."
    }

    # Publish artifacts required by E2E (run real app + real NSIS installer).
    $pubDst = Join-Path $BundleDir "publish"
    New-Item -ItemType Directory -Force -Path $pubDst | Out-Null
    foreach ($f in @("Plume.exe", "Plume_0.1.0_x64-setup.exe")) {
        $src = Join-Path $RepoDir "publish\$f"
        if (-not (Test-Path -LiteralPath $src)) { throw "Missing $src — run 'tauri build --bundles nsis' first and update publish/." }
        Copy-Item -LiteralPath $src -Destination (Join-Path $pubDst $f) -Force
    }
}

function New-StagingPackage {
    param([string]$RepoDir, [string]$StagingDir)
    if (Test-Path -LiteralPath $StagingDir) { Remove-Item -LiteralPath $StagingDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $StagingDir | Out-Null

    # Minimal self-contained tree so tests/e2e-native-isolated.mjs resolves root correctly.
    $pkg = Join-Path $StagingDir "pkg"
    New-Item -ItemType Directory -Force -Path (Join-Path $pkg "tests\tools") | Out-Null
    Copy-Item -LiteralPath (Join-Path $RepoDir "tests\e2e-native-isolated.mjs") -Destination (Join-Path $pkg "tests\e2e-native-isolated.mjs") -Force
    Copy-Item -LiteralPath (Join-Path $RepoDir "tests\cdpSession.mjs") -Destination (Join-Path $pkg "tests\cdpSession.mjs") -Force
    Copy-Item -LiteralPath (Join-Path $RepoDir "tests\tools\SessionIsolationHelper.cs") -Destination (Join-Path $pkg "tests\tools\SessionIsolationHelper.cs") -Force
    Copy-Item -LiteralPath (Join-Path $RepoDir "tests\tools\CdpOwnershipProbe.cs") -Destination (Join-Path $pkg "tests\tools\CdpOwnershipProbe.cs") -Force

    # Copy `src` & `src-tauri` markers only if any test reads them; e2e-native-isolated uses root/tests/tools only.
    New-PrebuiltTestBundle -RepoDir $RepoDir -BundleDir $pkg

    $rtDir = Join-Path $pkg "runtime"
    New-Item -ItemType Directory -Force -Path $rtDir | Out-Null
    $nodeSrc = Get-NodeExe
    Copy-Item -LiteralPath $nodeSrc -Destination (Join-Path $rtDir "node.exe") -Force

    Copy-Item -LiteralPath (Join-Path $RepoDir "scripts\run-isolated-native-tests.ps1") -Destination (Join-Path $StagingDir "run-isolated-native-tests.ps1") -Force
    return $pkg
}

# Pure, testable report acceptance check. Uses explicit loop variables only (never nested $_ shadowing).
function Test-IsolatedNativeReport {
    param(
        [object]$Report,
        [string]$HostComputerName = "",
        [string]$ExpectedMode = ""
    )
    $missing = New-Object System.Collections.Generic.List[string]
    $reasons = New-Object System.Collections.Generic.List[string]
    if ($null -eq $Report) {
        return [pscustomobject]@{ ok = $false; clipAllOk = $false; vmNameOk = $false; modeOk = $false; missing = @("report-null"); reasons = @("report is null") }
    }

    $failedCount = 0
    $passedCount = 0
    [void][int]::TryParse([string]$Report.failed, [ref]$failedCount)
    [void][int]::TryParse([string]$Report.passed, [ref]$passedCount)
    if ($failedCount -ne 0 -or $passedCount -lt 10) {
        $reasons.Add("failed=$failedCount passed=$passedCount (require failed=0 and passed>=10)")
    }

    $resultsArr = @()
    if ($Report.results) { $resultsArr = @($Report.results) }

    $reqPrefixes = @("ISO-GATE:", "ISO-RUST-DEF:", "ISO-RUST-IGN:", "ISO-CLIP-1:", "ISO-CLIP-2:", "ISO-CLIP-3:", "ISO-CLIP-4:", "ISO-NSIS-1:", "ISO-NSIS-2:", "ISO-NSIS-3:")
    foreach ($reqPrefix in $reqPrefixes) {
        $foundReqOk = $false
        foreach ($item in $resultsArr) {
            if ($null -eq $item) { continue }
            if (([string]$item.name).StartsWith($reqPrefix, [System.StringComparison]::Ordinal) -and $item.ok -eq $true) {
                $foundReqOk = $true
                break
            }
        }
        if (-not $foundReqOk) { $missing.Add($reqPrefix) }
    }

    $clipAllOk = $true
    for ($clipNum = 1; $clipNum -le 4; $clipNum++) {
        $clipPrefix = "ISO-CLIP-" + $clipNum + ":"
        $clipItemOk = $false
        foreach ($clipItem in $resultsArr) {
            if ($null -eq $clipItem) { continue }
            if (([string]$clipItem.name).StartsWith($clipPrefix, [System.StringComparison]::Ordinal) -and $clipItem.ok -eq $true) {
                $clipItemOk = $true
                break
            }
        }
        if (-not $clipItemOk) { $clipAllOk = $false }
    }

    $vmNameOk = $true
    $modeOk = $true
    if ($ExpectedMode) {
        $actualMode = ""
        if ($Report.identity -and $Report.identity.mode) { $actualMode = [string]$Report.identity.mode }
        $modeOk = ($actualMode -eq $ExpectedMode)
        if (-not $modeOk) { $reasons.Add("mode '$actualMode' != '$ExpectedMode'") }
    }
    if ($HostComputerName) {
        $actualComputer = ""
        if ($Report.identity -and $Report.identity.computerName) { $actualComputer = [string]$Report.identity.computerName }
        $vmNameOk = ($actualComputer -ne "" -and $actualComputer -ine $HostComputerName)
        if (-not $vmNameOk) { $reasons.Add("computerName '$actualComputer' equals host '$HostComputerName'") }
    }

    $overallOk = ($reasons.Count -eq 0 -and $missing.Count -eq 0 -and $clipAllOk -and $vmNameOk -and $modeOk)
    return [pscustomobject]@{
        ok        = $overallOk
        clipAllOk = $clipAllOk
        vmNameOk  = $vmNameOk
        modeOk    = $modeOk
        missing   = @($missing.ToArray())
        reasons   = @($reasons.ToArray())
    }
}

function Invoke-InsideIsolatedCore {
    param(
        [string]$PkgDir,
        [string]$WorkDir,
        [string]$Token,
        [string]$ManifestPath,
        [string]$HelperExe
    )
    $me = Get-SelfIdentity -HelperExe $HelperExe
    $manifestObj = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
    if ($manifestObj.token -ne $Token -or $Token.Length -lt 16) { throw "Isolation token mismatch or too short." }

    if ($manifestObj.mode -eq "windows-sandbox") {
        if ($me.computerName -ieq $manifestObj.hostComputerName) {
            throw "Isolation proof FAILED: running computer name '$($me.computerName)' equals host computer name '$($manifestObj.hostComputerName)'. Refusing to run."
        }
        if ($me.computerName -ine $manifestObj.expectedVmComputerName) {
            throw "Isolation proof FAILED: computer name mismatch ($($me.computerName) != $($manifestObj.expectedVmComputerName))."
        }
    } elseif ($manifestObj.mode -eq "separate-user") {
        $meSidNorm = ConvertTo-SidText $me.userSid
        if (-not $meSidNorm) { throw "Isolation proof FAILED: current process user SID is empty or malformed ('$($me.userSid)')." }
        $forbSidsAll = @()
        if ($manifestObj.forbiddenUserSid) { $forbSidsAll += [string]$manifestObj.forbiddenUserSid }
        if ($manifestObj.forbiddenUserSids) { $forbSidsAll += @($manifestObj.forbiddenUserSids | ForEach-Object { [string]$_ }) }
        foreach ($fsid in $forbSidsAll) {
            if ($meSidNorm -eq (ConvertTo-SidText $fsid)) {
                throw "Isolation proof FAILED: user SID equals forbidden host user SID ($($me.userSid)); same account shares HKCU."
            }
        }
        if ($manifestObj.expectedChildUserSid -and ($meSidNorm -ne (ConvertTo-SidText $manifestObj.expectedChildUserSid))) {
            throw "Isolation proof FAILED: current user SID $meSidNorm != expectedChildUserSid $($manifestObj.expectedChildUserSid)."
        }
        $forbSessionsAll = @($manifestObj.forbiddenSessionIds | ForEach-Object { ConvertTo-UInt32Strict $_ "forbiddenSessionIds" })
        $forbSessions = @($forbSessionsAll | Where-Object { $_ -gt 0 })
        if ($forbSessions.Count -eq 0 -or ($forbSessions -contains [uint32]$me.sessionId)) {
            throw "Isolation proof FAILED: current SessionId $($me.sessionId) is in forbiddenSessionIds (or forbiddenSessionIds is empty)."
        }
        $wtsAll = @(Get-WtsSessions -HelperExe $HelperExe)
        $wtsMine = @($wtsAll | Where-Object { $null -ne $_.sessionId -and ([int]$_.sessionId) -eq [int]$me.sessionId })
        if ($wtsMine.Count -ne 1) {
            throw "Isolation proof FAILED: WTS session table has $($wtsMine.Count) entries for SessionId $($me.sessionId) (need exactly 1 to prove the logged-on account)."
        }
        if (-not (Test-WtsAccountIdentity $wtsMine[0])) {
            throw "Isolation proof FAILED: WTS entry for SessionId $($me.sessionId) has empty login userName or non 'wts-account-lookup' source (process-inferred SIDs never prove login identity)."
        }
        if ((ConvertTo-SidText $wtsMine[0].userSid) -ne $meSidNorm) {
            throw "Isolation proof FAILED: WTS logged-on account SID for SessionId $($me.sessionId) ($($wtsMine[0].userSid)) != current process user SID ($meSidNorm)."
        }
    } else {
        throw "Unknown isolation mode in manifest: $($manifestObj.mode)"
    }

    Write-Host "==> Verified isolated execution environment: mode=$($manifestObj.mode) user=$($me.userName) SID=$($me.userSid) SessionId=$($me.sessionId) Computer=$($me.computerName) Winsta=$($me.windowStation)"

    $oldToken = $env:PLUME_ISOLATED_TOKEN
    $oldManifest = $env:PLUME_ISOLATED_MANIFEST
    $oldClipFlag = $env:PLUME_ISOLATED_CLIPBOARD_SESSION
    $oldReport = $env:PLUME_ISOLATED_REPORT
    $oldTmp = $env:PLUME_TEST_TMP
    $oldAppData = $env:APPDATA
    $oldLocalAppData = $env:LOCALAPPDATA
    $oldUserProfile = $env:USERPROFILE
    $oldUserSid = $env:PLUME_ISOLATED_USER_SID

    $isoAppData = Join-Path $WorkDir "iso_appdata"
    $isoLocal = Join-Path $WorkDir "iso_localappdata"
    New-Item -ItemType Directory -Force -Path $isoAppData, $isoLocal | Out-Null
    $reportFile = Join-Path $WorkDir "native_isolated_report.json"

    try {
        $env:PLUME_ISOLATED_TOKEN = $Token
        $env:PLUME_ISOLATED_MANIFEST = $ManifestPath
        $env:PLUME_ISOLATED_CLIPBOARD_SESSION = "1"
        $env:PLUME_ISOLATED_REPORT = $reportFile
        $env:PLUME_ISOLATED_USER_SID = $me.userSid
        $env:PLUME_TEST_TMP = $WorkDir
        $env:APPDATA = $isoAppData
        $env:LOCALAPPDATA = $isoLocal
        $env:USERPROFILE = $isoLocal

        $nodeExe = Join-Path $PkgDir "runtime\node.exe"
        if (-not (Test-Path -LiteralPath $nodeExe)) { $nodeExe = (Get-NodeExe) }
        $nodeRun = Invoke-NativeLines -FilePath $nodeExe -Arguments @((Join-Path $PkgDir "tests\e2e-native-isolated.mjs"))
        $nodeRun.Lines | ForEach-Object { Write-Host $_ }
        $nodeExit = $nodeRun.ExitCode
        if ($nodeExit -ne 0) { throw "Isolated native test script failed with exit code $nodeExit." }
    } finally {
        $env:PLUME_ISOLATED_TOKEN = $oldToken
        $env:PLUME_ISOLATED_MANIFEST = $oldManifest
        $env:PLUME_ISOLATED_CLIPBOARD_SESSION = $oldClipFlag
        $env:PLUME_ISOLATED_REPORT = $oldReport
        $env:PLUME_TEST_TMP = $oldTmp
        $env:APPDATA = $oldAppData
        $env:LOCALAPPDATA = $oldLocalAppData
        $env:USERPROFILE = $oldUserProfile
        $env:PLUME_ISOLATED_USER_SID = $oldUserSid
    }

    if (-not (Test-Path -LiteralPath $reportFile)) {
        throw "Isolated native E2E report was not produced at $reportFile"
    }
    $report = Get-Content -LiteralPath $reportFile -Raw | ConvertFrom-Json
    $coreReportCheck = Test-IsolatedNativeReport -Report $report
    if (-not $coreReportCheck.ok) {
        throw "Isolated native test report failed mandatory verification: missing=[$($coreReportCheck.missing -join ',')] reasons=[$($coreReportCheck.reasons -join ';')]"
    }
    return $report
}

# Windows Sandbox maps C:\PlumeIsoWork with <ReadOnly>true</ReadOnly> — it is INPUT ONLY.
# All VM-side writes (helper compilation, package copy, manifest, isolated APPDATA, reports) go to VM-local
# NTFS storage C:\PlumeIsoVmLocal (never into C:\PlumeIsoWork). Only final report/done files are written to
# the writable output mapping C:\PlumeSandboxOut (<ReadOnly>false</ReadOnly>).
function Get-VmSandboxLocalLayout {
    param([string]$LocalRoot = "C:\PlumeIsoVmLocal")
    if ([string]::IsNullOrWhiteSpace($LocalRoot)) { throw "LocalRoot cannot be empty." }
    return [pscustomobject]@{
        LocalRoot      = $LocalRoot
        LocalPkgDir    = Join-Path $LocalRoot "pkg"
        HelperBuildDir = Join-Path $LocalRoot "helper-build"
        WorkDir        = Join-Path $LocalRoot "work"
    }
}

function Initialize-VmSandboxLocalWorkspace {
    param([string]$SharedWorkDir, [object]$Layout)
    if ([string]::IsNullOrWhiteSpace($SharedWorkDir) -or -not (Test-Path -LiteralPath $SharedWorkDir)) {
        throw "SharedWorkDir '$SharedWorkDir' does not exist or is unreadable."
    }
    $srcPkgDir = Join-Path $SharedWorkDir "pkg"
    if (-not (Test-Path -LiteralPath $srcPkgDir)) { throw "Staging package not found at $srcPkgDir" }

    # Create directories ONLY under VM-local Layout.LocalRoot. Never write under SharedWorkDir.
    New-Item -ItemType Directory -Force -Path $Layout.LocalRoot | Out-Null
    New-Item -ItemType Directory -Force -Path $Layout.LocalPkgDir | Out-Null
    New-Item -ItemType Directory -Force -Path $Layout.HelperBuildDir | Out-Null
    New-Item -ItemType Directory -Force -Path $Layout.WorkDir | Out-Null

    $rc = Invoke-NativeQuiet -FilePath "robocopy.exe" -Arguments @($srcPkgDir, $Layout.LocalPkgDir, "/E", "/NFL", "/NDL", "/NJH", "/NJS")
    if ($rc -ge 8) { throw "robocopy from read-only shared package to VM-local folder failed with exit $rc" }

    $helper = Get-HelperExe -BuildDir $Layout.HelperBuildDir -RepoDir $Layout.LocalPkgDir
    return [pscustomobject]@{
        StagingPkgDir = $Layout.LocalPkgDir
        HelperExe     = $helper
        WorkDir       = $Layout.WorkDir
    }
}

function New-SandboxWsbContent {
    param([string]$WorkDir, [string]$OutDir)
    $escWork = [System.Security.SecurityElement]::Escape($WorkDir)
    $escOut = [System.Security.SecurityElement]::Escape($OutDir)
    $lines = @(
        "<Configuration>",
        "  <ClipboardRedirection>Disable</ClipboardRedirection>",
        "  <MappedFolders>",
        "    <MappedFolder><HostFolder>$escWork</HostFolder><SandboxFolder>C:\PlumeIsoWork</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>",
        "    <MappedFolder><HostFolder>$escOut</HostFolder><SandboxFolder>C:\PlumeSandboxOut</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>",
        "  </MappedFolders>",
        "  <LogonCommand>",
        "    <Command>cmd.exe /c C:\PlumeIsoWork\run_boot.cmd</Command>",
        "  </LogonCommand>",
        "</Configuration>"
    )
    return ($lines -join "`r`n")
}

function Invoke-SelfTest {
    $stDir = Join-Path ([System.IO.Path]::GetTempPath()) ("plume_runner_selftest_" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $stDir | Out-Null
    try {
        # 1. Real .wsb XML generation check
        $wsbFile = Join-Path $stDir "test.wsb"
        Write-Utf8NoBom -Path $wsbFile -Content (New-SandboxWsbContent -WorkDir $stDir -OutDir $stDir)
        $xml = [xml](Get-Content -LiteralPath $wsbFile -Raw)
        if ($xml.Configuration.ClipboardRedirection -ne "Disable") { throw "SelfTest: .wsb ClipboardRedirection != Disable" }
        Write-Host "PASS SELFTEST .wsb XML has <ClipboardRedirection>Disable</ClipboardRedirection>"

        # 2. Real manifest writer check: no BOM + valid JSON parse in both PowerShell and Node
        $nodeExe = Get-NodeExe
        $mPath = Join-Path $stDir "manifest.json"
        $mObj = [ordered]@{ isolatedNativeTests = $true; mode = "separate-user"; token = "0123456789abcdef0123456789abcdef" }
        Write-Utf8NoBom -Path $mPath -Content ($mObj | ConvertTo-Json -Depth 4)
        $bytes = [System.IO.File]::ReadAllBytes($mPath)
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { throw "SelfTest: manifest has BOM!" }
        $npRes = Invoke-NativeLines -FilePath $nodeExe -Arguments @("-e", "const fs=require('fs');const s=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));if(s.token!=='0123456789abcdef0123456789abcdef')process.exit(2);console.log('node-json-ok')", $mPath)
        if ($npRes.ExitCode -ne 0 -or ($npRes.Lines -join "").Trim() -ne "node-json-ok") { throw "SelfTest: Node JSON.parse of manifest failed" }
        Write-Host "PASS SELFTEST manifest UTF-8 无 BOM 且 PowerShell / Node JSON.parse 均可直接解析"

        # 2b. Full real New-StagingPackage test (compiles Rust test exe via cargo test --no-run, copies publish + node + scripts).
        Write-Host "==> SelfTest: staging full package via New-StagingPackage (cargo test --no-run + publish + node)..."
        $stageDir = Join-Path $stDir "stage_test"
        $pkgPath = New-StagingPackage -RepoDir $repoRoot -StagingDir $stageDir
        $mustExist = @(
            (Join-Path $pkgPath "tests\e2e-native-isolated.mjs"),
            (Join-Path $pkgPath "tests\cdpSession.mjs"),
            (Join-Path $pkgPath "tests\tools\SessionIsolationHelper.cs"),
            (Join-Path $pkgPath "tests\tools\CdpOwnershipProbe.cs"),
            (Join-Path $pkgPath "native-tests\plume_lib_tests.exe"),
            (Join-Path $pkgPath "publish\Plume.exe"),
            (Join-Path $pkgPath "publish\Plume_0.1.0_x64-setup.exe"),
            (Join-Path $pkgPath "runtime\node.exe")
        )
        foreach ($f in $mustExist) {
            if (-not (Test-Path -LiteralPath $f)) { throw "SelfTest: staged package missing required file $f" }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $stageDir "run-isolated-native-tests.ps1"))) { throw "SelfTest: staged runner script missing" }
        # Verify staged runner parses with PS 5.1 parser
        $perrs = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $stageDir "run-isolated-native-tests.ps1"), [ref]$null, [ref]$perrs)
        if ($perrs -and $perrs.Count -gt 0) { throw "SelfTest: staged runner PS1 parse errors: $($perrs[0].Message)" }
        Write-Host "PASS SELFTEST 完整隔离暂存包真实构建成功（Rust 测试二进制、publish 双产物、独立 node.exe、隔离脚本全部就位且语法有效）"

        # 3. Real assertIsolatedSession() matrix via Node (never touches clipboard or NSIS).
        $env:PLUME_ISO_GATE_SELFTEST = "1"
        try {
            $gRes = Invoke-NativeLines -FilePath $nodeExe -Arguments @((Join-Path $repoRoot "tests\e2e-native-isolated.mjs"))
            $gRes.Lines | ForEach-Object { Write-Host $_ }
            if ($gRes.ExitCode -ne 0) { throw "SelfTest: isolation gate self-test matrix failed (exit $($gRes.ExitCode))" }
        } finally {
            $env:PLUME_ISO_GATE_SELFTEST = $null
        }
        # 3b. Native CDP ownership + cross-PLUME_TEST_TMP port mutex self-test (zero real window / clipboard).
        $env:PLUME_ISO_CDP_GUARD_SELFTEST = "1"
        try {
            $cRes = Invoke-NativeLines -FilePath $nodeExe -Arguments @((Join-Path $repoRoot "tests\e2e-native-isolated.mjs"))
            $cRes.Lines | ForEach-Object { Write-Host $_ }
            if ($cRes.ExitCode -ne 0) { throw "SelfTest: native CDP ownership / cross-temp port lock self-test failed (exit $($cRes.ExitCode))" }
        } finally {
            $env:PLUME_ISO_CDP_GUARD_SELFTEST = $null
        }
        # 4. Verify .wsb read-only input vs writable output mappings
        $mfs = @($xml.Configuration.MappedFolders.MappedFolder)
        $inMap = $mfs | Where-Object { $_.SandboxFolder -eq "C:\PlumeIsoWork" } | Select-Object -First 1
        $outMap = $mfs | Where-Object { $_.SandboxFolder -eq "C:\PlumeSandboxOut" } | Select-Object -First 1
        if (-not $inMap -or [string]$inMap.ReadOnly -ne "true") { throw "SelfTest: input mapping C:\PlumeIsoWork must be ReadOnly=true" }
        if (-not $outMap -or [string]$outMap.ReadOnly -ne "false") { throw "SelfTest: output mapping C:\PlumeSandboxOut must be ReadOnly=false" }
        Write-Host "PASS SELFTEST .wsb 输入映射 C:\PlumeIsoWork 为 ReadOnly=true、输出映射 C:\PlumeSandboxOut 为 ReadOnly=false"

        # 5. PowerShell SID pure-function tests (must NEVER cast S-1-... to uint32; fail closed on unknown SID)
        $sSelf = "S-1-5-21-111111111-222222222-333333333-40001"
        $sHost = "S-1-5-21-111111111-222222222-333333333-1001"
        $synthSessions = @(
            [pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" },
            [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-account-lookup" }
        )
        $rGood = Get-SeparateSessionIsolationInputs -Sessions $synthSessions -SelfSessionId 5 -SelfUserSid $sSelf -ConsoleSessionId 1
        if ($rGood.forbiddenSessionIds -contains 5 -or -not ($rGood.forbiddenSessionIds -contains 1)) { throw "SelfTest: forbiddenSessionIds wrong: $($rGood.forbiddenSessionIds -join ',')" }
        if ($rGood.forbiddenUserSids -contains $sSelf -or -not ($rGood.forbiddenUserSids -contains $sHost)) { throw "SelfTest: forbiddenUserSids wrong: $($rGood.forbiddenUserSids -join ',')" }
        $expectThrowCases = @(
            @{ Name = "console 会话用户 SID 与当前用户 SID 相同(大小写不同)时抛错终止"; Sessions = $synthSessions; SelfSid = $sHost.ToLower(); ConsoleId = 1 },
            @{ Name = "当前会话 WTS userSid 为空时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = ""; userSidSource = "none" }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "console 会话 WTS userSid 为空(无法确认身份)时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = ""; userSidSource = "none" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-account-lookup" }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "进程自身 userSid 非合法 SID 字符串时抛错终止"; Sessions = $synthSessions; SelfSid = "not-a-sid"; ConsoleId = 1 },
            @{ Name = "当前会话就是物理 console 会话时抛错终止"; Sessions = $synthSessions; SelfSid = $sSelf; ConsoleId = 5 },
            @{ Name = "WTS 会话表为空时抛错终止"; Sessions = @(); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "没有任何可确认的不同用户 SID 时失败关闭抛错"; Sessions = @([pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-account-lookup" }); SelfSid = $sSelf; ConsoleId = 0 },
            @{ Name = "当前会话 WTS 登录名为空（即使 SID 等于进程 SID 且来源伪装为 wts-account-lookup）时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = ""; userSid = $sSelf; userSidSource = "wts-account-lookup" }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "当前会话 userSidSource 为进程推断 wts-other-process-sid 时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-other-process-sid" }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "当前会话 userSidSource 缺失时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "同一会话出现多个 WTS 条目（多进程 SID 混杂）时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = "HOST\hostuser"; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = ""; userSid = $sSelf; userSidSource = "wts-other-process-sid" }); SelfSid = $sSelf; ConsoleId = 1 },
            @{ Name = "console 会话登录名为空（无法确认宿主账户）时抛错终止"; Sessions = @([pscustomobject]@{ sessionId = 1; state = 0; userName = ""; userSid = $sHost; userSidSource = "wts-account-lookup" }, [pscustomobject]@{ sessionId = 5; state = 0; userName = "ISO\selfuser"; userSid = $sSelf; userSidSource = "wts-account-lookup" }); SelfSid = $sSelf; ConsoleId = 1 }
        )
        foreach ($tc in $expectThrowCases) {
            $threw = $false
            try {
                [void](Get-SeparateSessionIsolationInputs -Sessions $tc.Sessions -SelfSessionId 5 -SelfUserSid $tc.SelfSid -ConsoleSessionId $tc.ConsoleId)
            } catch { $threw = $true }
            if (-not $threw) { throw "SelfTest SID gate FAILED to reject: $($tc.Name)" }
            Write-Host "PASS SELFTEST SID 门禁正确拒绝 :: $($tc.Name)"
        }
        Write-Host "PASS SELFTEST SID 全部按字符串比较（S-1-... 不做 uint32 强转），不同用户 SID 场景正确生成禁止列表"

        # 6. REAL NTFS Deny-Write ACL simulation of Windows Sandbox <ReadOnly>true</ReadOnly> mapped folder:
        #    Run the EXACT Initialize-VmSandboxLocalWorkspace used by -InsideSandbox against a write-denied folder.
        $simShared = Join-Path $stDir "sim_readonly_share"
        $simPkg = Join-Path $simShared "pkg"
        New-Item -ItemType Directory -Force -Path (Join-Path $simPkg "tests\tools") | Out-Null
        Copy-Item -LiteralPath (Join-Path $repoRoot "tests\tools\SessionIsolationHelper.cs") -Destination (Join-Path $simPkg "tests\tools\SessionIsolationHelper.cs") -Force
        Set-Content -LiteralPath (Join-Path $simPkg "marker_readonly_source.txt") -Value "READ_ONLY_PKG_OK" -Encoding Ascii
        $beforeFiles = @(Get-ChildItem -LiteralPath $simShared -Recurse -File | ForEach-Object { $_.FullName })
        $origSddl = (Get-Acl -LiteralPath $simShared).Sddl
        $curUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        $aclRo = Get-Acl -LiteralPath $simShared
        # Deny ONLY write/delete rights (never ListDirectory/ReadData — a real <ReadOnly>true</ReadOnly> share stays readable).
        $writeDeleteRights = [System.Security.AccessControl.FileSystemRights](
            [int][System.Security.AccessControl.FileSystemRights]::Write -bor
            [int][System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
            [int][System.Security.AccessControl.FileSystemRights]::Delete
        )
        $denyRule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $curUserSid,
            $writeDeleteRights,
            ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),
            [System.Security.AccessControl.PropagationFlags]::None,
            [System.Security.AccessControl.AccessControlType]::Deny
        )
        [void]$aclRo.AddAccessRule($denyRule)
        Set-Acl -LiteralPath $simShared -AclObject $aclRo
        try {
            $writeBlocked = $false
            try { [System.IO.File]::WriteAllText((Join-Path $simShared "should_be_blocked.txt"), "x") } catch { $writeBlocked = $true }
            if (-not $writeBlocked) { throw "SelfTest: simulated read-only share is NOT actually write-protected (ACL deny ineffective)" }

            $simLayout = Get-VmSandboxLocalLayout -LocalRoot (Join-Path $stDir "vm_local_sim")
            $simPrep = Initialize-VmSandboxLocalWorkspace -SharedWorkDir $simShared -Layout $simLayout
            if (-not (Test-Path -LiteralPath $simPrep.HelperExe)) { throw "SelfTest: helper was not compiled into VM-local helper-build dir" }
            if ($simPrep.HelperExe.StartsWith($simShared, [System.StringComparison]::OrdinalIgnoreCase)) { throw "SelfTest: helper exe landed inside read-only share!" }
            if (-not (Test-Path -LiteralPath (Join-Path $simPrep.StagingPkgDir "marker_readonly_source.txt"))) { throw "SelfTest: package was not copied to VM-local dir" }
            $simManifestPath = Join-Path $simPrep.WorkDir "manifest.json"
            Write-Utf8NoBom -Path $simManifestPath -Content '{"ok":true}'
            if (-not (Test-Path -LiteralPath $simManifestPath)) { throw "SelfTest: manifest.json was not written into VM-local work dir" }
            $selfIdFromSim = Get-SelfIdentity -HelperExe $simPrep.HelperExe
            if ($selfIdFromSim.userSid -ne $curUserSid.Value) { throw "SelfTest: compiled VM-local helper failed identity query" }

            $afterFiles = @(Get-ChildItem -LiteralPath $simShared -Recurse -File | ForEach-Object { $_.FullName })
            if (($beforeFiles -join "|") -ne ($afterFiles -join "|")) { throw "SelfTest: files inside read-only share were modified!" }
            Write-Host "PASS SELFTEST 真实 NTFS 拒绝写入(只读映射)目录实测：沙盒初始化仅在 VM 本地可写目录编译 Helper、复制包与写 manifest，只读共享目录零写入"
        } finally {
            $aclRestore = New-Object System.Security.AccessControl.DirectorySecurity
            $aclRestore.SetSecurityDescriptorSddlForm($origSddl)
            Set-Acl -LiteralPath $simShared -AclObject $aclRestore
        }

        # 7. Rust libtest summary parser self-test — BOTH synthetic matrix AND real staged test binary `--skip` execution.
        #    (`--skip` filters out the ONLY clipboard test -> 0 ignored / 1 filtered out -> safe to run on host!)
        $env:PLUME_ISO_RUST_PARSER_SELFTEST = "1"
        $env:PLUME_ISO_RUST_TEST_BIN = Join-Path $pkgPath "native-tests\plume_lib_tests.exe"
        try {
            $rpRes = Invoke-NativeLines -FilePath $nodeExe -Arguments @((Join-Path $repoRoot "tests\e2e-native-isolated.mjs"))
            $rpRes.Lines | ForEach-Object { Write-Host $_ }
            if ($rpRes.ExitCode -ne 0) { throw "SelfTest: Rust summary parser / real --skip run verification failed (exit $($rpRes.ExitCode))" }
        } finally {
            $env:PLUME_ISO_RUST_PARSER_SELFTEST = $null
            $env:PLUME_ISO_RUST_TEST_BIN = $null
        }

        # 8. Host report acceptance checks: ALL 4 clip records pass -> PASS; missing any ONE -> FAIL.
        function New-SampleFullPassReport {
            $items = @(
                [pscustomobject]@{ name = "ISO-GATE: verified"; ok = $true },
                [pscustomobject]@{ name = "ISO-RUST-DEF: rust def pass"; ok = $true },
                [pscustomobject]@{ name = "ISO-RUST-IGN: rust clip pass"; ok = $true },
                [pscustomobject]@{ name = "ISO-CLIP-1: 独立会话内真实窗口 HWND CF_HDROP copy 往返"; ok = $true },
                [pscustomobject]@{ name = "ISO-CLIP-2: 独立会话内真实窗口 CF_HDROP move + DropEffect 往返"; ok = $true },
                [pscustomobject]@{ name = "ISO-CLIP-3: 隔离会话内 PowerShell STA → Plume CF_HDROP 读取互通"; ok = $true },
                [pscustomobject]@{ name = "ISO-CLIP-4: 隔离会话内 Plume → PowerShell STA 读取 CF_HDROP 互通"; ok = $true },
                [pscustomobject]@{ name = "ISO-NSIS-1: nsis install ok"; ok = $true },
                [pscustomobject]@{ name = "ISO-NSIS-2: nsis launch ok"; ok = $true },
                [pscustomobject]@{ name = "ISO-NSIS-3: uninstall ok"; ok = $true }
            )
            return [pscustomobject]@{
                identity = [pscustomobject]@{ mode = "windows-sandbox"; computerName = "SANDBOXVM-TEST99" }
                passed = 10
                failed = 0
                results = $items
            }
        }
        $rFull = Test-IsolatedNativeReport -Report (New-SampleFullPassReport) -HostComputerName "HOST-PC" -ExpectedMode "windows-sandbox"
        if (-not $rFull.ok -or -not $rFull.clipAllOk) { throw "SelfTest report check FAILED: full passing report was rejected! clipAllOk=$($rFull.clipAllOk) missing=$($rFull.missing -join ',')" }
        Write-Host "PASS SELFTEST 报告汇总：四条剪贴板与全部必检项齐全通过时判定为通过（ALL_FOUR_PASS=True）"

        foreach ($dropNum in 1..4) {
            $repMiss = New-SampleFullPassReport
            $dropPrefix = "ISO-CLIP-" + $dropNum + ":"
            $repMiss.results = @($repMiss.results | Where-Object { -not ([string]$_.name).StartsWith($dropPrefix, [System.StringComparison]::Ordinal) })
            $repMiss.passed = 9
            # Also set failed=0 in one variant? Here simulate removed record with passed=9 & failed=0: count check catches it;
            # also simulate failed=0, passed=10 by duplicating a non-required info line so ONLY item-level presence catches it:
            $repMiss.passed = 10
            $repMiss.results = @($repMiss.results) + [pscustomobject]@{ name = "EXTRA-INFO: unrelated passing row"; ok = $true }
            $mCheck = Test-IsolatedNativeReport -Report $repMiss -HostComputerName "HOST-PC" -ExpectedMode "windows-sandbox"
            if ($mCheck.ok -or $mCheck.clipAllOk -or -not ($mCheck.missing -contains $dropPrefix)) {
                throw "SelfTest report check FAILED: missing $dropPrefix was not rejected! ok=$($mCheck.ok) clipAllOk=$($mCheck.clipAllOk)"
            }
            Write-Host "PASS SELFTEST 报告汇总：缺 $($dropPrefix) 任一项（即使 passed 计数凑够）也判为失败（clipAllOk=False）"
        }

        $repItemFail = New-SampleFullPassReport
        $repItemFail.results[5].ok = $false
        $mFail = Test-IsolatedNativeReport -Report $repItemFail -HostComputerName "HOST-PC" -ExpectedMode "windows-sandbox"
        if ($mFail.ok -or $mFail.clipAllOk) { throw "SelfTest report check FAILED: ok=false clip item was accepted" }
        Write-Host "PASS SELFTEST 报告汇总：某条剪贴板记录 ok=false 时判为失败"

        $repVmSame = New-SampleFullPassReport
        $repVmSame.identity.computerName = "HOST-PC"
        $mVm = Test-IsolatedNativeReport -Report $repVmSame -HostComputerName "HOST-PC" -ExpectedMode "windows-sandbox"
        if ($mVm.ok -or $mVm.vmNameOk) { throw "SelfTest report check FAILED: VM computerName == host was accepted" }
        Write-Host "PASS SELFTEST 报告汇总：VM computerName 与宿主相同被判为失败"

        Write-Host "ISOLATED RUNNER SELF-TEST ALL PASSED (zero clipboard / registry / installer side effects)"
        exit 0
    } finally {
        Remove-Item -LiteralPath $stDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$repoRoot = Get-RepoRoot
if ($SelfTest) { Invoke-SelfTest }

# ---------------------------------------------------------------------------
# Inside Windows Sandbox VM
# ---------------------------------------------------------------------------
if ($InsideSandbox) {
    $layout = Get-VmSandboxLocalLayout -LocalRoot "C:\PlumeIsoVmLocal"
    try {
        if ([string]::IsNullOrWhiteSpace($OutputDir)) { throw "Missing -OutputDir bootstrap parameter." }
        # OutputDir is mapped from host with <ReadOnly>false</ReadOnly> — safe for final report files.
        New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

        # All package copies, helper compilation, manifest and test temp dirs live in VM-local NTFS C:\PlumeIsoVmLocal.
        $prepared = Initialize-VmSandboxLocalWorkspace -SharedWorkDir $SharedWorkDir -Layout $layout
        $stagingPkg = $prepared.StagingPkgDir
        $helper = $prepared.HelperExe
        if (-not (Test-Path -LiteralPath (Join-Path $stagingPkg "runtime\node.exe"))) {
            throw "Staged runtime\node.exe missing in VM-local package $stagingPkg"
        }

        $me = Get-SelfIdentity -HelperExe $helper
        $hostNameClean = [string]$ExpectedHostComputerName
        if (-not $hostNameClean) { throw "Missing ExpectedHostComputerName bootstrap parameter." }
        if ($me.computerName -ieq $hostNameClean) {
            throw "InsideSandbox bootstrap refused: computer name '$($me.computerName)' equals host '$hostNameClean'. Not in an isolated VM!"
        }
        $token = ([guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N"))
        $workDir = $prepared.WorkDir
        $manifestPath = Join-Path $workDir "manifest.json"
        $mObj = [ordered]@{
            isolatedNativeTests = $true
            mode = "windows-sandbox"
            isolatedVm = $true
            clipboardRedirectionDisabled = $true
            token = $token
            hostComputerName = $hostNameClean
            expectedVmComputerName = [string]$me.computerName
            forbiddenSessionIds = @()
            forbiddenSessionId = 0
            forbiddenUserSid = ""
        }
        Write-Utf8NoBom -Path $manifestPath -Content ($mObj | ConvertTo-Json -Depth 6)

        $summary = Invoke-InsideIsolatedCore -PkgDir $stagingPkg -WorkDir $workDir -Token $token -ManifestPath $manifestPath -HelperExe $helper
        $reportJson = $summary | ConvertTo-Json -Depth 10
        Write-Utf8NoBom -Path (Join-Path $OutputDir "report.json") -Content $reportJson
        Write-Utf8NoBom -Path (Join-Path $OutputDir "done.flag") -Content "OK:$token"
        exit 0
    } catch {
        try {
            if (-not [string]::IsNullOrWhiteSpace($OutputDir)) {
                New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
                Write-Utf8NoBom -Path (Join-Path $OutputDir "error.txt") -Content ("ERROR: " + $_.ToString())
            }
        } catch {}
        exit 1
    }
}

# ---------------------------------------------------------------------------
# Inside an already logged-in SEPARATE Windows session (Switch User / RDP)
# ---------------------------------------------------------------------------
if ($InsideSeparateSession -or $SeparateSession) {
    $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("plume_sep_sess_" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $workDir | Out-Null
    try {
        $helper = Get-HelperExe -BuildDir $workDir -RepoDir $repoRoot
        $me = Get-SelfIdentity -HelperExe $helper
        $allSessions = @(Get-WtsSessions -HelperExe $helper)

        # Determine host / forbidden sessions and user SIDs (pure string SID comparison, fail closed on unknown identity).
        $isoInputs = Get-SeparateSessionIsolationInputs `
            -Sessions $allSessions `
            -SelfSessionId ([int]$me.sessionId) `
            -SelfUserSid ([string]$me.userSid) `
            -ConsoleSessionId ([int]$me.activeConsoleSessionId) `
            -ExtraForbiddenSessionIds $ForbiddenSessionId `
            -ExtraForbiddenUserSids $ForbiddenUserSid
        $forbSessionsArr = @($isoInputs.forbiddenSessionIds)
        $forbUserSidsArr = @($isoInputs.forbiddenUserSids)
        $selfSidNorm = [string]$isoInputs.selfUserSid

        # Stage package (prebuilt Rust test exe + node.exe + publish artifacts + script).
        $pkgDir = New-StagingPackage -RepoDir $repoRoot -StagingDir (Join-Path $workDir "stage")
        $token = ([guid]::NewGuid().ToString("N") + [guid]::NewGuid().ToString("N"))
        $manifestPath = Join-Path $workDir "manifest.json"
        $mObj = [ordered]@{
            isolatedNativeTests = $true
            mode = "separate-user"
            isolatedVm = $false
            clipboardRedirectionDisabled = $false
            token = $token
            hostComputerName = [string]$me.computerName
            expectedVmComputerName = ""
            forbiddenSessionIds = @($forbSessionsArr)
            forbiddenSessionId = [uint32]$forbSessionsArr[0]
            forbiddenUserSid = [string]$forbUserSidsArr[0]
            forbiddenUserSids = @($forbUserSidsArr)
            expectedChildUserSid = $selfSidNorm
        }
        Write-Utf8NoBom -Path $manifestPath -Content ($mObj | ConvertTo-Json -Depth 6)

        $summary = Invoke-InsideIsolatedCore -PkgDir $pkgDir -WorkDir $workDir -Token $token -ManifestPath $manifestPath -HelperExe $helper
        Write-Host ("ISOLATED NATIVE TESTS PASSED: " + $summary.passed + " checks, 0 failed.")
        exit 0
    } finally {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------------------
# Host default mode: -WindowsSandbox
# ---------------------------------------------------------------------------
$sandboxExe = Join-Path $env:WINDIR "System32\WindowsSandbox.exe"
if (-not $WindowsSandbox) {
    Write-Host "This entry point runs real system-clipboard and NSIS tests ONLY in an isolated Windows session."
    Write-Host "Usage:"
    Write-Host "  -WindowsSandbox  : runs inside Windows Sandbox (VM) with <ClipboardRedirection>Disable</ClipboardRedirection>."
    Write-Host "  -SeparateSession : run AFTER switching/logging in to a DIFFERENT Windows user session (or RDP session) on this machine."
    exit 0
}

if (-not (Test-Path -LiteralPath $sandboxExe)) {
    Write-Error "Windows Sandbox is not enabled on this machine (C:\Windows\System32\WindowsSandbox.exe missing). Enable it in an elevated terminal with: Enable-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM -All ; then restart Windows. Alternatively log in to a different Windows user session (Switch User / RDP) and run -SeparateSession."
    exit 3
}

$stamp = Get-Date -Format "yyyyMMdd_HHmmss"
$hostOutDir = Join-Path ([System.IO.Path]::GetTempPath()) "plume_sandbox_report_$stamp"
New-Item -ItemType Directory -Force -Path $hostOutDir | Out-Null
$hostWorkDir = Join-Path ([System.IO.Path]::GetTempPath()) "plume_sandbox_work_$stamp"
New-Item -ItemType Directory -Force -Path $hostWorkDir | Out-Null

try {
    Write-Host "==> Staging self-contained test bundle (Rust test binary, publish artifacts, node.exe, scripts)..."
    $stagedPkg = New-StagingPackage -RepoDir $repoRoot -StagingDir $hostWorkDir
    # Verify staging manifest/JS files are UTF-8 readable without BOM issues.
    $wsbPath = Join-Path $hostWorkDir "plume-isolated-tests.wsb"
    $escWork = [System.Security.SecurityElement]::Escape($hostWorkDir)
    $escOut = [System.Security.SecurityElement]::Escape($hostOutDir)
    $hostComputer = [string]$env:COMPUTERNAME
    if (-not $hostComputer) { $hostComputer = [System.Environment]::MachineName }

    # ClipboardRedirection = Disable prevents host <-> VM clipboard redirection by Windows Sandbox.
    Write-Utf8NoBom -Path $wsbPath -Content (New-SandboxWsbContent -WorkDir $hostWorkDir -OutDir $hostOutDir)

    $wsbContentCheck = Get-Content -LiteralPath $wsbPath -Raw
    if ($wsbContentCheck -notlike "*<ClipboardRedirection>Disable</ClipboardRedirection>*") {
        throw "Generated .wsb does not disable ClipboardRedirection!"
    }

    $bootCmdLines = @(
        "@echo off",
        "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\PlumeIsoWork\run-isolated-native-tests.ps1 -InsideSandbox -SharedWorkDir C:\PlumeIsoWork -OutputDir C:\PlumeSandboxOut -ExpectedHostComputerName `"$hostComputer`" > C:\PlumeSandboxOut\boot.log 2>&1",
        "echo EXIT_CODE=%ERRORLEVEL% >> C:\PlumeSandboxOut\boot.log"
    )
    [System.IO.File]::WriteAllLines((Join-Path $hostWorkDir "run_boot.cmd"), $bootCmdLines, [System.Text.Encoding]::ASCII)

    Write-Host "Launching Windows Sandbox (ClipboardRedirection=Disabled)..."
    $proc = Start-Process -FilePath $sandboxExe -ArgumentList "`"$wsbPath`"" -PassThru
    $deadline = (Get-Date).AddMinutes(30)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath (Join-Path $hostOutDir "done.flag")) { break }
        if (Test-Path -LiteralPath (Join-Path $hostOutDir "error.txt")) { break }
        Start-Sleep -Seconds 5
        $proc.Refresh()
        if ($proc.HasExited) { break }
    }

    if (Test-Path -LiteralPath (Join-Path $hostOutDir "report.json")) {
        $rep = Get-Content -LiteralPath (Join-Path $hostOutDir "report.json") -Raw | ConvertFrom-Json
        Write-Host ("Sandbox report: passed=" + $rep.passed + " failed=" + $rep.failed + " vmComputer=" + $rep.identity.computerName)
        $rep.results | ForEach-Object { Write-Host ($(if ($_.ok) { "PASS " } else { "FAIL " }) + $_.name + " :: " + $_.detail) }
        $destReport = Join-Path $repoRoot "isolated-native-test-report.json"
        Copy-Item -LiteralPath (Join-Path $hostOutDir "report.json") -Destination $destReport -Force

        $hostCheck = Test-IsolatedNativeReport -Report $rep -HostComputerName $hostComputer -ExpectedMode "windows-sandbox"

        try { $proc.CloseMainWindow() | Out-Null } catch {}
        Start-Sleep -Seconds 2
        if (-not $proc.HasExited) { try { $proc.Kill() } catch {} }

        if ($hostCheck.ok) { exit 0 }
        Write-Error "Sandbox report failed host-side verification (missing=[$($hostCheck.missing -join ',')] reasons=[$($hostCheck.reasons -join ';')] clipAllOk=$($hostCheck.clipAllOk) vmNameOk=$($hostCheck.vmNameOk) modeOk=$($hostCheck.modeOk))."
        exit 1
    }

    if (Test-Path -LiteralPath (Join-Path $hostOutDir "error.txt")) { Get-Content (Join-Path $hostOutDir "error.txt") | Write-Host }
    $bootLogHost = Join-Path $hostOutDir "boot.log"
    if (Test-Path -LiteralPath $bootLogHost) { Write-Host "=== Sandbox boot.log tail ==="; Get-Content -LiteralPath $bootLogHost | Select-Object -Last 60 | ForEach-Object { Write-Host $_ } }
    Write-Error "Sandbox did not produce a passing report. Inspect $hostOutDir"
    exit 1
} finally {
    # Clean staging (mapped read-only in sandbox, VM no longer needs it after exit).
    try { Remove-Item -LiteralPath $hostWorkDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
}