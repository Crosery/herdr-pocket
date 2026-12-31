# Atmamis (formerly Herdr Pocket) for a Windows computer: installs the `atma`, `hrp`, and `herdr-pocket`
# commands (all pointing to the same CLI), registers this computer with your relay and keeps it
# online in the background (starts hidden at logon).
# Runs as your user; no administrator rights. Windows 10 1809+ or 11, x64 or ARM64.
#
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.ps1))) -Server https://pocket.example.com
#
# or, from a saved copy:  powershell -ExecutionPolicy Bypass -File install-host.ps1 -Server https://pocket.example.com
#
#   -Server <url>       your relay. A phone that is already connected scans the QR code shown and approves.
#   -Code <CODE>        register with an invite or setup code instead (first computer on a new relay)
#   <invite link>       the same as one link: https://<server>/p/<CODE> or herdrpocket://pair?...
#   -Name <name>        device name (default: this computer's name)
#   -ReadOnly           phones and other computers may look but not type
#   -Version <x.y.z>    a given release instead of the latest
#   -Dir <path>         install folder (default %LOCALAPPDATA%\Programs\herdr-pocket)
#   -From <file>        install from a local release bundle (atmamis-<x.y.z>.tar.gz) instead of GitHub
#   -NoService          install the command only; then run `atma up` yourself
#
# With `irm ... | iex` (no parameters), set $env:ATMAMIS_SERVER (or $env:HERDR_POCKET_SERVER) first instead.
#
# In mainland China (by the time zone) GitHub and nodejs.org are slow or out of reach, so
# downloads go through mirrors first: ghfast.top / gh-proxy.com for the release, npmmirror.com
# for Node. Checksums still decide. $env:ATMAMIS_MIRROR = "1" (or $env:HERDR_POCKET_MIRROR = "1")
# turns that on anywhere, "0" turns it off; so does "update": {"region": "cn"|"global"} in an
# existing config.json (docs/config.md). Release sources are raced first and the fastest is used.
# From China, fetch the script itself through a mirror too:
#   & ([scriptblock]::Create((irm https://ghfast.top/https://raw.githubusercontent.com/atmamis/atmamis/main/scripts/install-host.ps1))) -Server https://pocket.example.com
# Later: `atma update` / `hrp update` installs new releases, `atma status` / `hrp status` shows the state (`herdr-pocket` alias also works).

[CmdletBinding()]
param(
  [Parameter(Position = 0)][string]$Link = "",
  [string]$Server = $(if ($env:ATMAMIS_SERVER) { $env:ATMAMIS_SERVER } else { $env:HERDR_POCKET_SERVER }),
  [string]$Code = "",
  [string]$Name = "",
  [switch]$ReadOnly,
  [string]$Version = "",
  [string]$Dir = "",
  [string]$From = "",
  [switch]$NoService
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue" # Windows PowerShell downloads crawl with the progress bar on
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repo = if ($env:ATMAMIS_REPO) { $env:ATMAMIS_REPO } elseif ($env:HERDR_POCKET_REPO) { $env:HERDR_POCKET_REPO } else { "atmamis/atmamis" }
$LegacyRepo = "Crosery/herdr-pocket"
$NodeMajor = 24

function Say([string]$m) { Write-Host "==> $m" -ForegroundColor Magenta }
function Warn([string]$m) { Write-Host "! $m" -ForegroundColor Yellow }
function Die([string]$m) { Write-Host "x $m" -ForegroundColor Red; throw $m }

function Fetch([string]$url, [string]$out) {
  for ($i = 1; $i -le 3; $i++) {
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $out -Headers @{ "User-Agent" = "atmamis-installer" }
      return
    } catch {
      if ($i -eq 3) { throw }
      Start-Sleep -Seconds 2
    }
  }
}

# Copy only regular directories and files (strictly skipping symlinks/junctions, *.sock, and *.tmp.*).
function CopyConfigTreeSafe([string]$srcRoot, [string]$dstRoot) {
  New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null
  foreach ($item in Get-ChildItem -LiteralPath $srcRoot -Force) {
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
    if ($item.Name -like "*.sock" -or $item.Name -like "*.tmp.*") { continue }
    $dstPath = Join-Path $dstRoot $item.Name
    if ($item.PSIsContainer) {
      CopyConfigTreeSafe $item.FullName $dstPath
    } else {
      Copy-Item -LiteralPath $item.FullName -Destination $dstPath -Force
    }
  }
}

# Resolve settings folder matching packages/update/src/paths.ts:
# ATMAMIS_HOME > ATMA_HOME > HERDR_POCKET_HOME > %APPDATA%\atmamis (one-time copy migration from
# %APPDATA%\herdr-pocket when present, never deleting the legacy directory).
function ResolveConfigDir {
  if ($env:ATMAMIS_HOME) { return $env:ATMAMIS_HOME }
  if ($env:ATMA_HOME) { return $env:ATMA_HOME }
  if ($env:HERDR_POCKET_HOME) { return $env:HERDR_POCKET_HOME }
  $primary = Join-Path $env:APPDATA "atmamis"
  $legacy = Join-Path $env:APPDATA "herdr-pocket"
  if (Test-Path -LiteralPath $primary) { return $primary }
  if (Test-Path -LiteralPath $legacy) {
    $stage = Join-Path $env:APPDATA (".atmamis-migrate-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
    try {
      CopyConfigTreeSafe $legacy $stage
      # [IO.Directory]::Move throws if $primary was created concurrently, never nesting $stage inside $primary.
      [IO.Directory]::Move($stage, $primary)
      return $primary
    } catch {
      if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $primary) { return $primary }
      return $legacy
    }
  }
  return $primary
}

# Mainland China by the time zone; ATMAMIS_MIRROR (or HERDR_POCKET_MIRROR) forces it either way,
# then `update.region` in config.json (docs/config.md).
function InChina {
  if ($env:ATMAMIS_MIRROR) {
    switch -regex ("$env:ATMAMIS_MIRROR") {
      "^(1|true|on|yes|cn)$" { $script:RegionWhy = "ATMAMIS_MIRROR"; return $true }
      "^(0|false|off|no|global)$" { $script:RegionWhy = "ATMAMIS_MIRROR"; return $false }
    }
  }
  switch -regex ("$env:HERDR_POCKET_MIRROR") {
    "^(1|true|on|yes|cn)$" { $script:RegionWhy = "HERDR_POCKET_MIRROR"; return $true }
    "^(0|false|off|no|global)$" { $script:RegionWhy = "HERDR_POCKET_MIRROR"; return $false }
  }
  $cfgDir = ResolveConfigDir
  $cfg = Join-Path $cfgDir "config.json"
  if (Test-Path -LiteralPath $cfg) {
    try {
      $region = (Get-Content -Raw -Encoding UTF8 -LiteralPath $cfg | ConvertFrom-Json).update.region
      $script:RegionWhy = "config.json update.region"
      if ($region -eq "cn") { return $true }
      if ($region -eq "global") { return $false }
    } catch {
      Warn "$cfg is not valid JSON; deciding by the time zone"
    }
  }
  $tz = [TimeZoneInfo]::Local.Id
  $script:RegionWhy = "time zone $tz"
  return ($tz -eq "China Standard Time") -or ($tz -in @("Asia/Shanghai", "Asia/Chongqing", "Asia/Chungking", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar", "PRC"))
}
$China = InChina
Say "download region: $(if ($China) { "cn" } else { "global" }) ($script:RegionWhy)"

# Release sources as prefixes put in front of a github.com address ("" is GitHub itself): the
# mirrors first in China, last elsewhere (protocol `sourcePrefixes`, install-host.sh PREFIXES).
$Mirrors = @("https://ghfast.top/", "https://gh-proxy.com/", "https://cdn.gh-proxy.com/", "https://edgeone.gh-proxy.com/")
$script:Prefixes = if ($China) { @($Mirrors + @("")) } else { @(@("") + $Mirrors) }

# Asks every source at once for the latest release's small SHA256SUMS (4 s each). Once one answers
# the others get 150 ms more; the fastest goes first, and one earlier in the order wins when it was
# at most 150 ms slower (protocol `pickFastest`). Nothing answered: the order stays as it is.
function RaceSources {
  $client = $null
  try {
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(4)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd("atmamis-installer")
    $url = "https://github.com/$Repo/releases/latest/download/SHA256SUMS"
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $tasks = @($script:Prefixes | ForEach-Object { $client.GetStringAsync($_ + $url) })
    $ms = @{}
    $firstOk = -1
    while ($clock.ElapsedMilliseconds -lt 4500 -and $ms.Count -lt $tasks.Count) {
      for ($i = 0; $i -lt $tasks.Count; $i++) {
        if ($ms.ContainsKey($i) -or -not $tasks[$i].IsCompleted) { continue }
        $ms[$i] = $clock.ElapsedMilliseconds
        if ($firstOk -lt 0 -and $tasks[$i].Status -eq "RanToCompletion") { $firstOk = $ms[$i] }
      }
      if ($firstOk -ge 0 -and $clock.ElapsedMilliseconds -ge $firstOk + 150) { break }
      Start-Sleep -Milliseconds 25
    }
    $best = -1
    for ($i = 0; $i -lt $tasks.Count; $i++) {
      if (-not $ms.ContainsKey($i) -or $tasks[$i].Status -ne "RanToCompletion" -or $tasks[$i].Result -notmatch "(atmamis|herdr-pocket)-") { continue }
      if ($best -lt 0 -or $ms[$i] + 150 -lt $ms[$best]) { $best = $i }
    }
    if ($best -lt 0) { return }
    $winner = $script:Prefixes[$best]
    $label = if ($winner) { ([Uri]$winner).Host } else { "github.com" }
    Say "fastest download source: $label ($($ms[$best]) ms)"
    $script:Prefixes = @(@($winner) + @($script:Prefixes | Where-Object { $_ -ne $winner }))
  } catch {
    Warn "could not race the download sources ($($_.Exception.Message)); trying them in order"
  } finally {
    if ($client) { $client.Dispose() }
  }
}

# A github.com file from the first source that delivers, in $script:Prefixes order (with legacy repo fallback).
function GhFetch([string]$url, [string]$out) {
  $last = $null
  $candidates = @($url)
  if ($url -match "/atmamis/atmamis/") { $candidates += ($url -replace "/atmamis/atmamis/", "/$LegacyRepo/") }
  foreach ($candidate in $candidates) {
    foreach ($p in $script:Prefixes) {
      try {
        Invoke-WebRequest -UseBasicParsing -Uri ($p + $candidate) -OutFile $out -Headers @{ "User-Agent" = "atmamis-installer" }
        return
      } catch {
        $last = $_
      }
    }
  }
  throw $last
}

function Sha256([string]$file) { (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() }

# The hash for one file in a sha256sum listing.
function SumFor([string]$listing, [string]$file) {
  foreach ($line in ($listing -split "`n")) {
    if ($line -match "^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$" -and (Split-Path -Leaf $Matches[2]) -eq $file) { return $Matches[1].ToLowerInvariant() }
  }
  return $null
}

function NewTemp {
  $t = Join-Path ([IO.Path]::GetTempPath()) ("atmamis-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Path $t | Out-Null
  return $t
}

# Folders with junctions inside: rmdir /s removes the links, never what they point to.
function RemoveTree([string]$path) {
  if (Test-Path -LiteralPath $path) { cmd /c rmdir /s /q "`"$path`"" | Out-Null }
}

function RemoveLink([string]$path) {
  if (Test-Path -LiteralPath $path) { cmd /c rmdir "`"$path`"" | Out-Null }
}

function LinkTarget([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  $t = (Get-Item -LiteralPath $path -Force).Target
  if ($t) { return [string]($t | Select-Object -First 1) }
  return $null
}

function Arch {
  $a = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  switch ($a) { "AMD64" { return "x64" } "ARM64" { return "arm64" } default { Die "no Node build for $a Windows" } }
}

function NodeOk([string]$node) {
  if (-not (Test-Path -LiteralPath $node)) { return $false }
  & $node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)" 2>$null
  return $LASTEXITCODE -eq 0
}

# A private Node in <Dir>\node: a fixed path the service and the command can rely on.
function PrivateNode {
  $node = Join-Path $Dir "node\node.exe"
  if (NodeOk $node) { return $node }
  $arch = Arch
  $base = "https://nodejs.org/dist/latest-v$NodeMajor.x"
  $tmp = NewTemp
  try {
    # The checksums from nodejs.org itself; npmmirror's latest-v* list can lag behind.
    try {
      Fetch "$base/SHASUMS256.txt" "$tmp\SHASUMS256.txt"
    } catch {
      if (-not $China) { throw }
      Fetch "https://npmmirror.com/mirrors/node/latest-v$NodeMajor.x/SHASUMS256.txt" "$tmp\SHASUMS256.txt"
    }
    $sums = Get-Content -Raw -LiteralPath "$tmp\SHASUMS256.txt"
    if ($sums -notmatch "(node-(v[0-9.]+)-win-$arch\.zip)") { Die "nodejs.org lists no win-$arch build" }
    $file = $Matches[1]
    $sources = @("$base/$file", "https://npmmirror.com/mirrors/node/$($Matches[2])/$file")
    if ($China) { [array]::Reverse($sources) }
    Say "downloading $file"
    try { Fetch $sources[0] "$tmp\$file" } catch { Fetch $sources[1] "$tmp\$file" }
    if ((Sha256 "$tmp\$file") -ne (SumFor $sums $file)) { Die "checksum mismatch for $file" }
    $x = Join-Path $tmp "x"
    New-Item -ItemType Directory -Path $x | Out-Null
    & $Tar -xf "$tmp\$file" -C $x
    if ($LASTEXITCODE -ne 0) { Expand-Archive -LiteralPath "$tmp\$file" -DestinationPath $x -Force }
    $unpacked = Get-ChildItem -LiteralPath $x -Directory | Select-Object -First 1
    RemoveTree (Join-Path $Dir "node")
    Move-Item -LiteralPath $unpacked.FullName -Destination (Join-Path $Dir "node")
  } finally {
    RemoveTree $tmp
  }
  if (-not (NodeOk $node)) { Die "the downloaded Node does not start" }
  return $node
}

function LatestTag {
  $repos = @($Repo)
  if ($Repo -ieq "atmamis/atmamis") { $repos += $LegacyRepo }
  foreach ($r in $repos) {
    try {
      $rObj = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$r/releases/latest" -Headers @{ "User-Agent" = "atmamis-installer" }
      if ($rObj.tag_name) { return [string]$rObj.tag_name }
    } catch {
      # try fallback repo
    }
  }
  return ""
}

# Unpack the release bundle into <Dir>\releases\<version> and point <Dir>\current at it.
function InstallBundle {
  $tmp = NewTemp
  try {
    if ($From) {
      $file = (Resolve-Path -LiteralPath $From).Path
    } else {
      $sumsFile = Join-Path $tmp "SHA256SUMS"
      $tag = ""
      RaceSources
      $bundleName = ""
      if ($Version) {
        $tag = "v" + $Version.TrimStart("v")
        GhFetch "https://github.com/$Repo/releases/download/$tag/SHA256SUMS" $sumsFile
      } else {
        # The newest release is the one its checksum list names (mirrors carry this file, not the API).
        try {
          GhFetch "https://github.com/$Repo/releases/latest/download/SHA256SUMS" $sumsFile
          $sumsText = Get-Content -Raw -LiteralPath $sumsFile
          if ($sumsText -match "atmamis-([0-9][^\s]*)\.tar\.gz") { $tag = "v" + $Matches[1]; $bundleName = "atmamis-$($Matches[1]).tar.gz" }
          elseif ($sumsText -match "herdr-pocket-([0-9][^\s]*)\.tar\.gz") { $tag = "v" + $Matches[1]; $bundleName = "herdr-pocket-$($Matches[1]).tar.gz" }
        } catch { }
        if (-not $tag) {
          $tag = LatestTag
          if ($tag) { GhFetch "https://github.com/$Repo/releases/download/$tag/SHA256SUMS" $sumsFile }
        }
      }
      if (-not $tag) { Die "$Repo has no release yet (or GitHub is unreachable): use -From <bundle>" }
      $ver = $tag.TrimStart("v")
      $sumsRaw = if (Test-Path -LiteralPath $sumsFile) { Get-Content -Raw -LiteralPath $sumsFile } else { "" }
      if (-not $bundleName -and $sumsRaw) {
        if (SumFor $sumsRaw "atmamis-$ver.tar.gz") { $bundleName = "atmamis-$ver.tar.gz" }
        elseif (SumFor $sumsRaw "herdr-pocket-$ver.tar.gz") { $bundleName = "herdr-pocket-$ver.tar.gz" }
      }
      $name = if ($bundleName) { $bundleName } else { "atmamis-$ver.tar.gz" }
      Say "downloading Atmamis $ver"
      $file = Join-Path $tmp $name
      try {
        GhFetch "https://github.com/$Repo/releases/download/$tag/$name" $file
      } catch {
        if ($name -eq "atmamis-$ver.tar.gz" -and -not $bundleName) {
          $name = "herdr-pocket-$ver.tar.gz"
          $file = Join-Path $tmp $name
          GhFetch "https://github.com/$Repo/releases/download/$tag/$name" $file
        } else {
          throw
        }
      }
      $want = SumFor $sumsRaw $name
      if (-not $want -or (Sha256 $file) -ne $want) { Die "checksum mismatch for $name" }
    }
    # The bundle's own unpacker: tar.exe can't make its links without Developer Mode.
    & $Tar -xzf $file -C $tmp "*/packages/update/src/untar.ts"
    $untar = Get-ChildItem -LiteralPath $tmp -Recurse -Filter "untar.ts" | Select-Object -First 1
    if ($LASTEXITCODE -ne 0 -or -not $untar) { Die "this bundle has no Windows unpacker: Windows needs Atmamis 0.1.2 or newer" }
    $ver = (& $Node --no-warnings $untar.FullName $file | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0 -or -not $ver) { Die "could not read the bundle's version" }
    $releases = Join-Path $Dir "releases"
    $target = Join-Path $releases $ver
    $current = Join-Path $Dir "current"
    $before = LinkTarget $current
    if ($before -and ($before.TrimEnd("\") -ieq $target) -and (Test-Path -LiteralPath $target)) {
      Say "Atmamis $ver is already installed"
    } else {
      New-Item -ItemType Directory -Force -Path $releases | Out-Null
      RemoveTree $target
      & $Node --no-warnings $untar.FullName $file $target | Out-Null
      if ($LASTEXITCODE -ne 0) { RemoveTree $target; Die "unpacking the bundle failed" }
      $got = & $Node --no-warnings (Join-Path $target "apps\hostd\src\cli.ts") --version
      if ($LASTEXITCODE -ne 0 -or $got -ne $ver) { RemoveTree $target; Die "the new copy does not start ($got)" }
      RemoveLink $current
      New-Item -ItemType Junction -Path $current -Target $target | Out-Null
      if ($before -and ($before.TrimEnd("\") -ine $target)) {
        $previous = Join-Path $Dir "previous"
        RemoveLink $previous
        New-Item -ItemType Junction -Path $previous -Target $before.TrimEnd("\") | Out-Null
      }
    }
    return $ver
  } finally {
    RemoveTree $tmp
  }
}

# Put <Dir>\bin on the user's PATH, keeping its type (REG_EXPAND_SZ) and other entries as they are.
function AddToPath([string]$bin) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  try {
    $raw = [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $parts = @($raw -split ";" | Where-Object { $_ })
    if ($parts -notcontains $bin) {
      $key.SetValue("Path", (($parts + $bin) -join ";"), [Microsoft.Win32.RegistryValueKind]::ExpandString)
      # Tell Explorer, so new terminals see it.
      [Environment]::SetEnvironmentVariable("ATMAMIS_PATH_SET", "1", "User")
      [Environment]::SetEnvironmentVariable("ATMAMIS_PATH_SET", $null, "User")
      Say "added $bin to your PATH (new terminals have it)"
    }
  } finally {
    $key.Close()
  }
  if (($env:Path -split ";") -notcontains $bin) { $env:Path = "$bin;$env:Path" }
}

# The installed CLI, run by Node directly: the .cmd would let cmd.exe split arguments at & or ^.
function HP { & $Node --no-warnings (Join-Path $Dir "current\apps\hostd\src\cli.ts") @args }
function DaemonRunning { try { (HP status | Out-String) -match "(?m)^daemon\s+running" } catch { $false } }
function ServiceRunning { try { (HP service status | Out-String) -match "(?m)^service\s+running" } catch { $false } }

# ---------------------------------------------------------------------------------------------------------------------------------

if ([Environment]::OSVersion.Platform -ne "Win32NT") { Die "this installer is for Windows; on macOS and Linux use scripts/install-host.sh" }
$Tar = Join-Path $env:SystemRoot "System32\tar.exe"
if (-not (Test-Path -LiteralPath $Tar)) { Die "Windows' tar.exe is missing (Windows 10 1803 or newer has it)" }
if (-not $Dir) { $Dir = Join-Path $env:LOCALAPPDATA "Programs\herdr-pocket" }
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Dir = (Resolve-Path -LiteralPath $Dir).Path

$Node = PrivateNode
$Installed = InstallBundle
Say "Atmamis $Installed is in $Dir"

# Primary command (`atma.cmd`) and deprecated compatibility shims (`hrp.cmd`, `herdr-pocket.cmd`), with paths
# relative to themselves (any user name works) and ATMA_INVOKED_AS / HRP_INVOKED_AS preserved per command.
$Bin = Join-Path $Dir "bin"
New-Item -ItemType Directory -Force -Path $Bin | Out-Null
foreach ($entry in @(
  @{ Name = "atma"; Note = "Atmamis primary CLI shim. Update with: atma update" },
  @{ Name = "hrp"; Note = "Deprecated compatibility shim for atma. Update with: atma update" },
  @{ Name = "herdr-pocket"; Note = "Deprecated compatibility alias for atma. Update with: atma update" }
)) {
  $shimPath = Join-Path $Bin "$($entry.Name).cmd"
  $shim = "@echo off`r`nsetlocal`r`nrem Written by install-host.ps1 ($($entry.Note))`r`nif not defined ATMA_INVOKED_AS set `"ATMA_INVOKED_AS=$($entry.Name)`"`r`nif not defined HRP_INVOKED_AS set `"HRP_INVOKED_AS=$($entry.Name)`"`r`n`"%~dp0..\node\node.exe`" --no-warnings `"%~dp0..\current\apps\hostd\src\cli.ts`" %*`r`n"
  [IO.File]::WriteAllText($shimPath, $shim, [Text.Encoding]::ASCII)
}
AddToPath $Bin

$hc = Get-Command hc -ErrorAction SilentlyContinue
if (-not $hc -and -not (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA "Programs\herdr-core\hc.exe"))) {
  Warn "herdr (hc) is not installed yet: install herdr first, then your agents show up"
}

# Register unless this computer already is (with the same relay).
$homeDir = ResolveConfigDir
$config = Join-Path $homeDir "hostd.json"
$registered = $false
if ((Test-Path -LiteralPath $config) -and -not ($Link + $Code)) {
  $currentServer = ""
  try { $currentServer = [string](Get-Content -Raw -LiteralPath $config | ConvertFrom-Json).server } catch {}
  $wanted = ([string]$Server).TrimEnd("/")
  if ($wanted -and $wanted -notmatch "^https?://") { $wanted = "https://$wanted" }
  if ($currentServer -and (-not $wanted -or $wanted -eq $currentServer)) {
    $registered = $true
    Say "already registered with $currentServer"
  }
}
if (-not $registered) {
  if ($Server -or $Link -or $Code) {
    $a = @("login")
    if ($Link) { $a += $Link }
    if ($Server) { $a += @("--server", $Server) }
    if ($Code) { $a += @("--code", $Code) }
    if ($Name) { $a += @("--name", $Name) }
    HP @a
    if ($LASTEXITCODE -ne 0) { Die "registering this computer did not finish; run the installer again" }
    $registered = $true
  } else {
    Warn "no -Server given: the command is installed, this computer is not registered yet"
  }
}

if ($NoService -or -not $registered) {
  $s = if ($Server) { " --server $Server" } else { "" }
  Write-Host ""
  Write-Host "Next"
  Write-Host "  atma up$s     register (if needed) and keep this computer online"
  Write-Host "  atma service install   start it hidden at logon"
  Write-Host "  atma update            install new releases (deprecated compat aliases: hrp, herdr-pocket)"
  return
}

if ((DaemonRunning) -and -not (ServiceRunning)) {
  Warn "Atmamis is already running in a terminal: stop it (Ctrl+C) so the background service can take over"
}
$svc = @("service", "install")
if ($ReadOnly) { $svc += "--read-only" }
HP @svc
if ($LASTEXITCODE -ne 0) { Die "setting up the background service failed" }

for ($i = 0; $i -lt 15; $i++) {
  if (DaemonRunning) { break }
  Start-Sleep -Seconds 1
}
Write-Host ""
HP status
$primaryState = Join-Path $env:LOCALAPPDATA "atmamis"
$legacyState = Join-Path $env:LOCALAPPDATA "herdr-pocket"
$stateLogDir = if ((Test-Path -LiteralPath $primaryState) -or -not (Test-Path -LiteralPath $legacyState)) { $primaryState } else { $legacyState }
$log = Join-Path $stateLogDir "hostd.log"
Write-Host ""
Write-Host "Atmamis runs in the background and starts when you log on."
Write-Host "  Logs     $log"
Write-Host "  Update   atma update"
Write-Host "  Invite   atma pair     (QR code for a phone or another computer)"
Write-Host "  Stop     atma service remove"
Write-Host "  Aliases  hrp, herdr-pocket (deprecated compatibility shims)"
