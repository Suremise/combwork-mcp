# Exercises setup\teardown.ps1's Invoke-Teardown (uninstall's logic) non-elevated, in a temp folder ($Dir), with fake
# outside actions that are strict (asking one to undo what is already undone is an error) and a crash hook at every
# boundary. Storage is created by setup's own Use-StorageFolder with receipts in a test HKCU key; this user stands in for
# Administrators. Prints one JSON line of results for test\units.test.js.
param([Parameter(Mandatory = $true)][string]$Dir)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\setup\acl.ps1')
. (Join-Path $PSScriptRoot '..\setup\teardown.ps1')
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$SYSTEM = 'S-1-5-18'; $ADMINS = 'S-1-5-32-544'
$trusted = @($SYSTEM, $ADMINS, $script:TrustedInstaller, $me)
$who = @($SYSTEM, $ADMINS, $me)
$HKCU = [Microsoft.Win32.Registry]::CurrentUser
$r = [ordered]@{}
$script:n = 0

# A fresh fixture: an installed helper (as fakes), storage made by setup with receipts, a pool of $vms VMs.
function New-Fixture([int]$vms = 2) {
  $script:n++
  $b = Join-Path $Dir "t$($script:n)"
  New-Item -ItemType Directory -Force $b | Out-Null
  $f = [pscustomobject]@{
    base = $b; state = (Join-Path $b 'state'); disk = (Join-Path $b 'disk'); install = (Join-Path $b 'install')
    keyPath = "Software\hyperv-mcp-test-$([guid]::NewGuid().ToString('n'))"
    sys = @{ service = 'running'; rights = $true; group = $true; helper = $true; vms = $vms; job = $null; approve = $true; removeLeft = 0; deleteFail = $false; strict = @(); calls = New-Object Collections.ArrayList
      # MC-1583: the helper's VMs as its remove plan names them; the one question's answer ($null: the mode asked, or
      # remove when asked to choose) and a hook run while it is open; the answer when asked again after a change.
      vmList = @(for ($i = 1; $i -le $vms; $i++) { [pscustomobject]@{ vmId = "vm-$i"; name = "hvmcp-$i"; folder = (Join-Path $b "disk\pool\i-$i") } })
      answer = $null; onConfirm = $null; onQuiesce = $null; changeAnswer = $true; shown = @(); changes = @(); plans = 0; approved = $null }
  }
  $pins = New-Object Collections.ArrayList
  $rk = Open-ReceiptKey $HKCU "$($f.keyPath)\Storage" $trusted $me
  try {
    foreach ($p in @($f.state, (Join-Path $f.state 'approvals'), $f.disk)) { [void](Use-StorageFolder $p @("$SYSTEM=FullControl", "$me=FullControl") $me $rk -Allowed $who -Owners $who -Pins $pins) }
  } finally { Close-Pins $pins; $rk.Dispose() }
  $k = $HKCU.OpenSubKey($f.keyPath, $true); $k.SetValue('InstallId', [guid]::NewGuid().ToString('n')); $k.Dispose()
  Set-Content (Join-Path $f.state 'journal.jsonl') '{"t":"epoch"}'
  New-Item -ItemType Directory -Force (Join-Path $f.disk 'images') | Out-Null; Set-Content (Join-Path $f.disk 'images\x.iso') 'iso'
  for ($i = 1; $i -le $vms; $i++) {
    New-Item -ItemType Directory -Force (Join-Path $f.disk "pool\i-$i") | Out-Null
    $vhd = Join-Path $f.disk "pool\i-$i\disk.vhdx"; Set-Content $vhd 'vhd'
    # As Hyper-V leaves a VM's files: its capability SID, the Virtual Machines group and the VM's own account.
    $acl = Get-Acl -LiteralPath $vhd
    foreach ($g in @('S-1-15-3-1024-2268835264-3721307629-241982045-173645152-1490879176-104643441-2915960892-1612460704', 'S-1-5-83-0', "S-1-5-83-1-1-2-3-$i")) {
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $g), 'FullControl', 'Allow')))
    }
    Set-Acl -LiteralPath $vhd -AclObject $acl
  }
  New-Item -ItemType Directory -Force $f.install | Out-Null; Set-Content (Join-Path $f.install 'helper.js') 'js'
  return $f
}

function New-Ops($f) {
  $s = $f.sys
  $strict = { param($m) $s.strict += $m; throw "STRICT: $m" }.GetNewClosure()
  return @{
    Say = { param($m) }
    ServiceState = { [void]$s.calls.Add('state'); $s.service }.GetNewClosure()
    StopService = { if ($s.service -ne 'running') { & $strict 'stop when not running' }; $s.service = 'stopped'; $s.helper = $false; [void]$s.calls.Add('stop') }.GetNewClosure()
    DeleteService = { if ($s.service -eq 'missing') { & $strict 'delete when missing' }; if ($s.deleteFail) { throw 'sc.exe delete failed (fake)' }; $s.service = 'missing'; [void]$s.calls.Add('delete-service') }.GetNewClosure()
    RemoveRights = { $s.rights = $false; [void]$s.calls.Add('rights') }.GetNewClosure()
    RemoveGroup = { $s.group = $false; [void]$s.calls.Add('group') }.GetNewClosure()
    HelperStatus = { if ($s.helper) { [pscustomobject]@{ vms = $s.vms; job = $s.job } } else { $null } }.GetNewClosure()
    # $s.onQuiesce (MC-1583 round 1): the pool changing between the status read before quiesce and quiesce itself.
    Quiesce = { param($purpose) if (-not $s.helper) { & $strict 'quiesce without a helper' }; if ($s.onQuiesce) { & $s.onQuiesce; $s.onQuiesce = $null }; [void]$s.calls.Add("quiesce:$purpose") }.GetNewClosure()
    PlanRemove = {
      if (-not $s.helper) { & $strict 'plan without a helper' }
      $s.plans++
      [void]$s.calls.Add('plan')
      [pscustomobject]@{ planId = ('p-{0:x16}' -f $s.plans); vms = @($s.vmList) }
    }.GetNewClosure()
    Confirm = {
      param($info)
      $s.shown += , $info
      [void]$s.calls.Add('confirm')
      if ($s.onConfirm) { & $s.onConfirm }
      if ($s.answer) { $s.answer } elseif ($info.mode -eq 'ask') { 'remove' } else { $info.mode }
    }.GetNewClosure()
    ConfirmChange = { param($was, $now) $s.changes += , [pscustomobject]@{ was = @($was | ForEach-Object { $_.vmId }); now = @($now | ForEach-Object { $_.vmId }) }; [void]$s.calls.Add('reconfirm'); $s.changeAnswer }.GetNewClosure()
    RemovePool = {
      param($planId)
      if (-not $s.helper) { & $strict 'remove without a helper' }
      if (-not $s.approve) { throw 'The remove plan was not approved (fake).' }
      $s.approved = $planId
      if (-not $s.removeLeft) { Get-ChildItem -LiteralPath (Join-Path $f.disk 'pool') -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force; $s.vmList = @() }
      $s.vms = $s.removeLeft
      [void]$s.calls.Add('remove-pool')
      return $s.removeLeft
    }.GetNewClosure()
  }
}

function Run($f, [string]$mode = 'remove', [string]$crashAt, [string[]]$rootOwners = $who) {
  $script:crashAt = $crashAt
  $crash = {
    param($b)
    if ($script:hookAt -and $b -eq $script:hookAt) { $script:hookAt = $null; & $script:hookDo }
    if ($script:crashAt -and $b -eq $script:crashAt) { $script:crashAt = $null; throw "CRASH:$b" }
  }
  Invoke-Teardown -Mode $mode -State $f.state -Install $f.install -Root $HKCU -KeyPath $f.keyPath `
    -Trusted $trusted -RootOwners $rootOwners -Who $who -Ops (New-Ops $f) -Crash $crash
}
# 'ok', 'cancelled' (MC-1583: the question's answer was no), or the error.
function Try-Run($f, [string]$mode = 'remove', [string]$crashAt, [string[]]$rootOwners = $who) {
  try { $res = @(Run $f $mode $crashAt $rootOwners); if ($res.Count -and $res[-1] -eq 'cancelled') { return 'cancelled' }; return 'ok' } catch { return $_.Exception.Message }
}
function Gone($f) { -not (Test-Path $f.state) -and -not (Test-Path $f.disk) -and -not (Test-Path $f.install) -and -not $HKCU.OpenSubKey($f.keyPath) -and $f.sys.service -eq 'missing' -and -not $f.sys.rights -and -not $f.sys.group -and -not $f.sys.strict.Count }
function Phase($f) { $k = $HKCU.OpenSubKey($f.keyPath); if (-not $k) { return $null }; try { $v = $k.GetValue('Teardown'); if ($v) { ($v | ConvertFrom-Json).phase } } finally { $k.Dispose() } }

# 1. The whole remove, then a crash at every boundary followed by a rerun to completion.
$f = New-Fixture
$r.full = Try-Run $f
$r.fullGone = Gone $f
$r.fullOrder = ($f.sys.calls | Where-Object { $_ -ne 'state' }) -join ','
$names = @('after:record', 'before:quiesce', 'after:quiesce', 'before:remove-pool', 'after:remove-pool', 'after:phase:pool-removed', 'before:stop', 'after:stop', 'after:phase:stopped',
  'before:delete:STATE', 'after:delete:STATE', 'before:delete:DISK', 'after:delete:DISK', 'after:phase:storage-removed', 'before:delete-service', 'after:delete-service', 'after:rights', 'after:group', 'after:install', 'after:phase:components-removed',
  'after:receipt:STATE', 'after:receipt:APPROVALS', 'after:receipt:DISK', 'after:installid', 'after:record-deleted')
$crashes = [ordered]@{}
foreach ($nm in $names) {
  $f = New-Fixture
  $b = $nm.Replace('STATE', [IO.Path]::GetFullPath($f.state)).Replace('APPROVALS', [IO.Path]::GetFullPath((Join-Path $f.state 'approvals')).ToLowerInvariant()).Replace('DISK', [IO.Path]::GetFullPath($f.disk))
  if ($nm -like 'after:receipt:*') { $b = 'after:receipt:' + $b.Substring(14).ToLowerInvariant() }
  $first = Try-Run $f 'remove' $b
  $second = Try-Run $f
  $crashes[$nm] = [ordered]@{ first = ($first -like "CRASH:*"); second = $second; gone = (Gone $f); strict = ($f.sys.strict -join ';') }
}
$r.crashes = $crashes

# 2. Fail closed: a forged policy.json (with and without a journal) and no receipts: refused, nothing deleted.
$fs = Join-Path $Dir 'forged'; $victim = Join-Path $Dir 'victim'
New-Item -ItemType Directory -Force (Join-Path $fs 'state'), (Join-Path $victim 'images') | Out-Null
Set-Content (Join-Path $victim 'images\keep.txt') 'keep'
Set-Content (Join-Path $fs 'state\policy.json') ('{"diskFolders":["' + $victim.Replace('\', '\\') + '"]}')
$ff = [pscustomobject]@{ state = (Join-Path $fs 'state'); disk = $victim; install = (Join-Path $fs 'install'); keyPath = "Software\hyperv-mcp-test-$([guid]::NewGuid().ToString('n'))"; sys = (New-Fixture 0).sys }
$r.forgedNoJournal = Try-Run $ff
Set-Content (Join-Path $fs 'state\journal.jsonl') '{"t":"epoch"}'
$r.forgedJournal = Try-Run $ff
$r.victimSurvives = Test-Path (Join-Path $victim 'images\keep.txt')
$r.forgedNoKey = -not $HKCU.OpenSubKey($ff.keyPath)

# 3. Identity mismatch (the disk folder deleted and made again), and a target replaced by a junction: refused, nothing changed.
$f = New-Fixture
Remove-Item -LiteralPath $f.disk -Recurse -Force
$sec = New-Object Security.AccessControl.DirectorySecurity; $sec.SetAccessRuleProtection($true, $false)
$sec.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $me), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))); $sec.SetOwner((New-Object Security.Principal.SecurityIdentifier $me))
[void][HvMcpStorage]::CreateSecure($f.disk, $sec.GetSecurityDescriptorBinaryForm())
$r.mismatch = Try-Run $f
$r.mismatchUnchanged = (Test-Path $f.state) -and $null -eq (Phase $f) -and $f.sys.service -eq 'running'
$f = New-Fixture
Remove-Item -LiteralPath $f.disk -Recurse -Force
$elsewhere = Join-Path $f.base 'elsewhere'; New-Item -ItemType Directory -Force $elsewhere | Out-Null; Set-Content (Join-Path $elsewhere 'keep.txt') 'keep'
& cmd.exe /c mklink /J $f.disk $elsewhere | Out-Null
$r.reparseTarget = Try-Run $f
$r.reparseKept = Test-Path (Join-Path $elsewhere 'keep.txt')

# 4. A junction inside a target: refused at verification (nothing changed); one slipped in after verification is removed as
# a link, never followed.
$f = New-Fixture
$out = Join-Path $f.base 'outside'; New-Item -ItemType Directory -Force $out | Out-Null; Set-Content (Join-Path $out 'keep.txt') 'keep'
& cmd.exe /c mklink /J (Join-Path $f.disk 'images\escape') $out | Out-Null
$r.innerJunction = Try-Run $f
$r.innerJunctionUnchanged = (Test-Path $f.disk) -and $null -eq (Phase $f)
$f = New-Fixture
$out2 = Join-Path $f.base 'outside'; New-Item -ItemType Directory -Force $out2 | Out-Null; Set-Content (Join-Path $out2 'keep.txt') 'keep'
$script:hookAt = 'after:phase:stopped'; $script:hookDo = { & cmd.exe /c mklink /J (Join-Path $f.disk 'images\escape') $out2 | Out-Null }.GetNewClosure()
$r.lateJunction = Try-Run $f
$r.lateJunctionKept = Test-Path (Join-Path $out2 'keep.txt')
$r.lateJunctionGone = Gone $f

# 5. A leftover in pool\ while the helper reports no VMs: refused at phase 1, nothing changed.
$f = New-Fixture 0
New-Item -ItemType Directory -Force (Join-Path $f.disk 'pool\stray') | Out-Null
$r.leftover = Try-Run $f
$r.leftoverUnchanged = $null -eq (Phase $f) -and $f.sys.service -eq 'running' -and (Test-Path $f.disk)

# 6. Cancelled approval; a remove job that leaves a VM; a failing sc delete: each stops, and a rerun completes.
$f = New-Fixture; $f.sys.approve = $false
$r.cancelled = Try-Run $f; $r.cancelledPhase = Phase $f
$f.sys.approve = $true; $r.cancelledRerun = Try-Run $f; $r.cancelledGone = Gone $f
$f = New-Fixture; $f.sys.removeLeft = 1
$r.vmLeft = Try-Run $f; $r.vmLeftPhase = Phase $f
$f.sys.removeLeft = 0; $f.sys.vms = 2; $r.vmLeftRerun = Try-Run $f; $r.vmLeftGone = Gone $f
$f = New-Fixture; $f.sys.deleteFail = $true
$r.scFail = Try-Run $f; $r.scFailPhase = Phase $f; $r.scFailServiceStopped = $f.sys.service -eq 'stopped'
$f.sys.deleteFail = $false; $r.scFailRerun = Try-Run $f; $r.scFailGone = Gone $f

# 7. KeepPool → reinstall → RemovePool; a mismatched resume; install refused during a teardown.
$f = New-Fixture
$r.keep = Try-Run $f 'keep'
$r.keepStorageKept = (Test-Path $f.state) -and (Test-Path (Join-Path $f.disk 'pool\i-1')) -and $null -eq (Phase $f) -and $f.sys.service -eq 'missing'
$k = $HKCU.OpenSubKey("$($f.keyPath)\Storage"); $r.keepReceiptsKept = $k.ValueCount; $k.Dispose()
$k = $HKCU.OpenSubKey($f.keyPath, $true); $k.SetValue('InstallId', [guid]::NewGuid().ToString('n')); $k.Dispose() # reinstall
$f.sys.service = 'running'; $f.sys.helper = $true; $f.sys.rights = $true; $f.sys.group = $true
New-Item -ItemType Directory -Force $f.install | Out-Null
$r.keepThenRemove = Try-Run $f; $r.keepThenRemoveGone = Gone $f
$f = New-Fixture
$r.keepCrash = Try-Run $f 'keep' 'after:phase:stopped'
$r.mismatchMode = Try-Run $f 'remove'
try { Assert-NoTeardown $HKCU $f.keyPath; $r.installDuring = 'allowed' } catch { $r.installDuring = $_.Exception.Message }
$r.keepFinish = Try-Run $f 'ask' # MC-1583: a resume with no option takes the recorded mode
try { Assert-NoTeardown $HKCU $f.keyPath; $r.installAfter = 'allowed' } catch { $r.installAfter = $_.Exception.Message }

# 8. MC-1583: the legacy path (installs from before receipts) is retired: storage without receipts is refused, untouched,
# whatever its owner or permissions, and the message points to the manual steps.
$script:n++
$lb = Join-Path $Dir "legacy$($script:n)"
$f = [pscustomobject]@{ base = $lb; state = (Join-Path $lb 'state'); disk = (Join-Path $lb 'disk'); install = (Join-Path $lb 'install'); keyPath = "Software\hyperv-mcp-test-$([guid]::NewGuid().ToString('n'))"; sys = (New-Fixture 0).sys }
foreach ($p in $f.state, $f.disk) { Set-ExclusiveAcl $p @("$SYSTEM=FullControl", "$me=FullControl") }
Set-Content (Join-Path $f.state 'journal.jsonl') '{"t":"epoch"}'
New-Item -ItemType Directory -Force $f.install | Out-Null
$r.legacyRefused = Try-Run $f 'remove'
$r.legacyUntouched = (Test-Path (Join-Path $f.state 'journal.jsonl')) -and (Test-Path $f.disk) -and -not $HKCU.OpenSubKey($f.keyPath) -and -not @($f.sys.calls | Where-Object { $_ -ne 'state' }).Count

# 9. The service started again after 'stopped' (a reboot, or Start-Service), then a rerun: it is stopped again before
# the first deletion. And after 'storage-removed': stopped before it is deleted.
$f = New-Fixture
$r.restartCrash = Try-Run $f 'remove' 'after:phase:stopped'
$f.sys.service = 'running'; $f.sys.helper = $true
$mark = $f.sys.calls.Count
$script:hookAt = 'before:delete:' + [IO.Path]::GetFullPath($f.state); $script:hookDo = { [void]$f.sys.calls.Add('deleting') }.GetNewClosure()
$r.restartRerun = Try-Run $f
$later = @($f.sys.calls | Select-Object -Skip $mark | Where-Object { $_ -ne 'state' })
$r.restartOrder = $later -join ','
$r.restartGone = Gone $f
$f = New-Fixture
$r.restart2Crash = Try-Run $f 'remove' 'after:phase:storage-removed'
$f.sys.service = 'running'
$mark = $f.sys.calls.Count
$r.restart2Rerun = Try-Run $f
$r.restart2Order = (@($f.sys.calls | Select-Object -Skip $mark | Where-Object { $_ -ne 'state' })) -join ','
$r.restart2Gone = Gone $f

# 10. Keep mode verifies the storage too, and acts on nothing it refuses: an untrusted legacy owner, a junction in the
# state folder, a receipt mismatch. No side-effect callback runs.
$sideEffects = { param($f) @($f.sys.calls | Where-Object { $_ -ne 'state' }).Count }
$f = New-Fixture
$jt = Join-Path $f.base 'jt'; New-Item -ItemType Directory -Force $jt | Out-Null
& cmd.exe /c mklink /J (Join-Path $f.state 'approvals\escape') $jt | Out-Null
$r.keepJunction = Try-Run $f 'keep'
$r.keepJunctionQuiet = (& $sideEffects $f) -eq 0 -and $null -eq (Phase $f)
$f = New-Fixture
Remove-Item -LiteralPath $f.state -Recurse -Force
[void][HvMcpStorage]::CreateSecure($f.state, $sec.GetSecurityDescriptorBinaryForm())
$r.keepMismatch = Try-Run $f 'keep'
$r.keepMismatchQuiet = (& $sideEffects $f) -eq 0 -and $null -eq (Phase $f)

# 11. A resumed run re-verifies before acting: a junction slipped into the state folder after the record is refused
# before quiesce writes there.
$f = New-Fixture
$r.resumeCrash = Try-Run $f 'keep' 'after:record'
$jt2 = Join-Path $f.base 'jt2'; New-Item -ItemType Directory -Force $jt2 | Out-Null
& cmd.exe /c mklink /J (Join-Path $f.state 'approvals\escape') $jt2 | Out-Null
[void]$f.sys.calls.Clear() # the first run's question (MC-1583) came before its crash: only the resume's calls count
$r.resumeTampered = Try-Run $f 'keep'
$r.resumeTamperedQuiet = (& $sideEffects $f) -eq 0 -and (Phase $f) -eq 'verified'

# 12. Hyper-V's grantee pattern is for disk folders only: the same capability-SID grant inside the state folder is
# refused (the VM disks in the fixture carry it, and are accepted).
$f = New-Fixture
$j = Join-Path $f.state 'journal.jsonl'
$acl = Get-Acl -LiteralPath $j
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier 'S-1-15-3-1024-2268835264-3721307629-241982045-173645152-1490879176-104643441-2915960892-1612460704'), 'FullControl', 'Allow')))
Set-Acl -LiteralPath $j -AclObject $acl
$r.capabilityInState = Try-Run $f
$r.capabilityInStateQuiet = $null -eq (Phase $f) -and (Test-Path $f.state)

# 13. MC-1557: -WhatIf verifies and says what would happen, and changes nothing: only reads are asked of the outside
# (every other op is strict), no record, the key's values and every file as they were. Both modes.
function Get-Snapshot($f) {
  $k = $HKCU.OpenSubKey($f.keyPath); $vals = @($k.GetValueNames() | Sort-Object | ForEach-Object { "$_=$($k.GetValue($_))" }) -join ';'; $k.Dispose()
  # Names, and each file's size and content hash (a folder's timestamp can still settle from the fixture's own writes).
  $files = @(Get-ChildItem -LiteralPath $f.base -Recurse -Force | ForEach-Object { if ($_.PSIsContainer) { "$($_.FullName)\" } else { "$($_.FullName)|$($_.Length)|$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)" } }) -join ';'
  return "$vals#$files"
}
$whatIf = [ordered]@{}
foreach ($m in @('remove', 'keep')) {
  $f = New-Fixture
  $before = Get-Snapshot $f
  $ops = New-Ops $f
  $said = New-Object Collections.ArrayList
  $ops.Say = { param($x) [void]$said.Add($x) }.GetNewClosure()
  foreach ($w in @('StopService', 'DeleteService', 'RemoveRights', 'RemoveGroup', 'Quiesce', 'RemovePool', 'PlanRemove', 'Confirm', 'ConfirmChange')) { $nm = $w; $ops[$w] = { throw "WHATIF CALLED $nm" }.GetNewClosure() }
  $res = try { Invoke-Teardown -Mode $m -State $f.state -Install $f.install -Root $HKCU -KeyPath $f.keyPath -Trusted $trusted -RootOwners $who -Who $who -Ops $ops -WhatIf; 'ok' } catch { $_.Exception.Message }
  $after = Get-Snapshot $f
  $diff = @(Compare-Object ($before -split ';') ($after -split ';') | ForEach-Object { "$($_.SideIndicator)$($_.InputObject)" }) -join ' '
  $whatIf[$m] = [ordered]@{ result = $res; unchanged = ($after -eq $before); diff = $diff; record = $null -eq (Phase $f); calls = (($f.sys.calls | Sort-Object -Unique) -join ','); said = ($said -join ' | ') }
}
$r.whatIf = $whatIf

# 14. MC-1557: the install folder's uninstall\ (the Installed apps entry's route) stays through the teardown; the rest
# of the install folder goes. An install without one goes whole, as before (every case above).
$f = New-Fixture
New-Item -ItemType Directory -Force (Join-Path $f.install 'uninstall') | Out-Null; Set-Content (Join-Path $f.install 'uninstall\uninstall.ps1') '# x'
New-Item -ItemType Directory -Force (Join-Path $f.install 'guests') | Out-Null; Set-Content (Join-Path $f.install 'guests\linux.js') 'js'
$r.keepsUninstall = Try-Run $f
$r.keepsUninstallLeft = @(Get-ChildItem -LiteralPath $f.install -Force | ForEach-Object { $_.Name }) -join ','
$r.keepsUninstallFile = Test-Path (Join-Path $f.install 'uninstall\uninstall.ps1')

# 15. MC-1583: the one confirmation, bound to the exact VMs.
$bind = [ordered]@{}
$state1 = { param($f) [ordered]@{ phase = (Phase $f); removed = (@($f.sys.calls | Where-Object { $_ -eq 'remove-pool' }).Count); storage = (Test-Path $f.state) -and (Test-Path $f.disk) } }
# The normal path: the VMs shown are the plan's; one question; the plan approved with no second one; all gone.
$f = New-Fixture
$res = Try-Run $f 'ask'
$bind.normal = [ordered]@{ result = $res; shownVms = @($f.sys.shown[0].vms | ForEach-Object { $_.vmId }); shownFolders = @($f.sys.shown[0].folders).Count; asked = (@($f.sys.calls | Where-Object { $_ -eq 'confirm' }).Count); reasked = @($f.sys.changes).Count; approved = [bool]$f.sys.approved; gone = (Gone $f); order = (@($f.sys.calls | Where-Object { $_ -ne 'state' }) -join ',') }
# A cancel: nothing written, quiesced, stopped or removed.
$f = New-Fixture; $f.sys.answer = 'no'
$bind.cancel = [ordered]@{ result = (Try-Run $f 'ask'); record = $null -eq (Phase $f); calls = (@($f.sys.calls | Where-Object { $_ -ne 'state' }) -join ','); service = $f.sys.service }
# Asked to choose, keep: the pool kept.
$f = New-Fixture; $f.sys.answer = 'keep'
$bind.askKeep = [ordered]@{ result = (Try-Run $f 'ask'); kept = (Test-Path (Join-Path $f.disk 'pool\i-1')); removed = @($f.sys.calls | Where-Object { $_ -eq 'remove-pool' }).Count }
# A VM added while the question is open: asked again (2 → 3); a no stops with nothing removed and the record kept; a
# rerun asks again, and a yes removes the pool as it is now.
$f = New-Fixture
$f.sys.onConfirm = { $f.sys.vmList += [pscustomobject]@{ vmId = 'vm-3'; name = 'hvmcp-3'; folder = (Join-Path $f.disk 'pool\i-3') }; $f.sys.vms = 3 }.GetNewClosure()
$f.sys.changeAnswer = $false
$bind.added = [ordered]@{ result = (Try-Run $f 'ask'); change = $f.sys.changes[0]; after = (& $state1 $f) }
$f.sys.changeAnswer = $true; $f.sys.onConfirm = $null
$bind.addedRerun = [ordered]@{ result = (Try-Run $f 'ask'); asked = (@($f.sys.calls | Where-Object { $_ -eq 'confirm' }).Count); reasked = @($f.sys.changes).Count; gone = (Gone $f) }
# The same count, another VM (vm-1 replaced by vm-9): asked again; a no removes nothing.
$f = New-Fixture
$f.sys.onConfirm = { $f.sys.vmList = @([pscustomobject]@{ vmId = 'vm-9'; name = 'hvmcp-9'; folder = (Join-Path $f.disk 'pool\i-9') }) + @($f.sys.vmList | Where-Object { $_.vmId -ne 'vm-1' }) }.GetNewClosure()
$f.sys.changeAnswer = $false
$bind.replaced = [ordered]@{ result = (Try-Run $f 'ask'); change = $f.sys.changes[0]; after = (& $state1 $f) }
# None confirmed, then a VM made before the answer: an empty confirmation never covers it: asked again; a no deletes no
# storage.
$f = New-Fixture 0
$f.sys.onConfirm = { $f.sys.vmList = @([pscustomobject]@{ vmId = 'vm-new'; name = 'hvmcp-new'; folder = (Join-Path $f.disk 'pool\i-new') }); $f.sys.vms = 1 }.GetNewClosure()
$f.sys.changeAnswer = $false
$bind.zeroToOne = [ordered]@{ result = (Try-Run $f 'ask'); shownVms = @($f.sys.shown[0].vms).Count; change = $f.sys.changes[0]; after = (& $state1 $f) }
# A resume with an empty recorded set and a live VM: asked again before anything is approved.
$f = New-Fixture 0
$first = Try-Run $f 'remove' 'after:record'
$f.sys.vmList = @([pscustomobject]@{ vmId = 'vm-late'; name = 'hvmcp-late'; folder = (Join-Path $f.disk 'pool\i-late') }); $f.sys.vms = 1
$f.sys.changeAnswer = $false
$bind.resumeEmpty = [ordered]@{ first = $first; result = (Try-Run $f 'remove'); asked = (@($f.sys.calls | Where-Object { $_ -eq 'confirm' }).Count); change = $f.sys.changes[0]; after = (& $state1 $f) }
# A resume against the same set: no second question.
$f = New-Fixture
$first = Try-Run $f 'remove' 'after:record'
$bind.resumeSame = [ordered]@{ first = $first; result = (Try-Run $f 'remove'); asked = (@($f.sys.calls | Where-Object { $_ -eq 'confirm' }).Count); reasked = @($f.sys.changes).Count; gone = (Gone $f) }
# Round 1: a VM made after phase 2's first status read, just before quiesce locks the pool (an empty pool confirmed):
# the count is read again after quiesce, so it is seen and asked about. A no keeps the record at 'verified' with all
# storage; a yes removes it through its own fresh remove plan.
$newVm = { param($f) $f.sys.vmList = @([pscustomobject]@{ vmId = 'vm-q'; name = 'hvmcp-q'; folder = (Join-Path $f.disk 'pool\i-q') }); $f.sys.vms = 1 }
$f = New-Fixture 0
$f.sys.onQuiesce = { & $newVm $f }.GetNewClosure(); $f.sys.changeAnswer = $false
$bind.atQuiesceNo = [ordered]@{ result = (Try-Run $f 'ask'); change = $f.sys.changes[0]; after = (& $state1 $f) }
$f = New-Fixture 0
$f.sys.onQuiesce = { & $newVm $f }.GetNewClosure()
$bind.atQuiesceYes = [ordered]@{ result = (Try-Run $f 'ask'); change = $f.sys.changes[0]; plans = $f.sys.plans; approved = $f.sys.approved; removed = (@($f.sys.calls | Where-Object { $_ -eq 'remove-pool' }).Count); gone = (Gone $f) }
# The same on a resume of an empty record: a VM made just before the resumed run's quiesce.
$f = New-Fixture 0
$first = Try-Run $f 'remove' 'after:record'
$f.sys.onQuiesce = { & $newVm $f }.GetNewClosure(); $f.sys.changeAnswer = $false
$bind.atQuiesceResume = [ordered]@{ first = $first; result = (Try-Run $f 'remove'); change = $f.sys.changes[0]; after = (& $state1 $f) }
# None confirmed and still none: no plan, no second question.
$f = New-Fixture 0
$bind.zeroStill = [ordered]@{ result = (Try-Run $f 'ask'); plans = $f.sys.plans; reasked = @($f.sys.changes).Count; gone = (Gone $f) }
$r.bind = $bind

# MC-1602 round 2: uninstall's own pre-confirmation status read (Get-HelperSummary over Read-HelperStatus, bounded),
# in Invoke-Teardown's real order, against a pipe that accepts and never answers (served here, overlapped, several
# instances): a keep reaches its question, saying the helper didn't answer; a remove refuses as for a helper that
# isn't running, with nothing changed. Neither hangs.
$script:silentName = "hvmcp-silent-$PID-$([guid]::NewGuid().ToString('n'))"
$script:servers = @(for ($i = 0; $i -lt 6; $i++) {
    $srv = New-Object IO.Pipes.NamedPipeServerStream($script:silentName, [IO.Pipes.PipeDirection]::InOut, 6, [IO.Pipes.PipeTransmissionMode]::Byte, [IO.Pipes.PipeOptions]::Asynchronous)
    $null = $srv.WaitForConnectionAsync() # accepted by the kernel; nothing here ever reads or answers
    $srv
  })
function Run-Silent($f, [string]$mode) {
  $ops = New-Ops $f
  $script:said = New-Object Collections.ArrayList
  $ops.HelperStatus = { Get-HelperSummary { Read-HelperStatus -TimeoutMs 1000 -PipeName $script:silentName } { param($m) [void]$script:said.Add($m) } }
  $t0 = Get-Date
  $res = try {
    $o = @(Invoke-Teardown -Mode $mode -State $f.state -Install $f.install -Root $HKCU -KeyPath $f.keyPath -Trusted $trusted -RootOwners $who -Who $who -Ops $ops -Crash { param($b) })
    if ($o.Count -and $o[-1] -eq 'cancelled') { 'cancelled' } else { 'ok' }
  } catch { $_.Exception.Message }
  [ordered]@{ result = $res; calls = (($f.sys.calls | Where-Object { $_ -ne 'state' }) -join ','); said = @($script:said); ms = [int]((Get-Date) - $t0).TotalMilliseconds; poolKept = (Test-Path (Join-Path $f.disk 'pool\i-1')) }
}
$r.silent = [ordered]@{ keep = (Run-Silent (New-Fixture) 'keep'); remove = (Run-Silent (New-Fixture) 'remove') }
foreach ($s in $script:servers) { $s.Dispose() }

[Console]::Out.WriteLine('RESULT:' + (ConvertTo-Json $r -Compress -Depth 6))
