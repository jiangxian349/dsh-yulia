param(
  [string]$Package=(Join-Path $PSScriptRoot '../..'),
  [ValidateSet('rust','js','auto')][string]$Engine='rust',
  [ValidateRange(1,500)][int]$Repeat=2,
  [string]$Asar=$env:DSH_ASAR,
  [ValidateRange(0,500)][int]$SampleEvery=0,
  [switch]$NoJit
)
$ErrorActionPreference='Stop'
$base=$PSScriptRoot
$hostRoot=[IO.Path]::GetFullPath((Join-Path $base '../../dist/perf-rust/host'))
$testHome=Join-Path $hostRoot ('host-'+[guid]::NewGuid().ToString('N'))
$Package=(Resolve-Path -LiteralPath $Package).Path
$AcpSource=(Resolve-Path -LiteralPath "$base/../..").Path
if (-not $Asar) { $Asar = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness/resources/app.asar' }
if (-not (Test-Path -LiteralPath $Asar -PathType Leaf)) { throw 'DSH asar missing' }
$Asar = (Resolve-Path -LiteralPath $Asar).Path
if(-not (Test-Path -LiteralPath (Join-Path $AcpSource 'antigravity-acp/test/mock-agy-acp.mjs'))){throw 'ACP mock missing'}
foreach($item in Get-ChildItem -LiteralPath Env:){
 if($item.Name -match '^(DSH_|AGY_|GITHUB_|ANTIGRAVITY_|HTTPS?_PROXY$|ALL_PROXY$|GOOGLE_|GEMINI_|MOCK_|CODEX_|OPENAI_|CHATGPT_)'){Remove-Item -LiteralPath ('Env:'+$item.Name)}
}
New-Item -ItemType Directory -Path "$testHome/AppData/Roaming","$testHome/AppData/Local","$testHome/.dsh","$testHome/tmp" -Force | Out-Null
$env:TMP=$env:TEMP=$env:TMPDIR="$testHome/tmp"
$env:HOME=$env:USERPROFILE=$testHome
$env:APPDATA="$testHome/AppData/Roaming"
$env:LOCALAPPDATA="$testHome/AppData/Local"
$env:DSH_ASAR=$Asar
Write-Output ('TEST ASAR ' + $Asar)
$env:DSH_YULIA_ENGINE=$Engine
$env:DSH_AGY_LOCAL_FILE="$testHome/.dsh/agy.json"
$env:DSH_AGY_MCP_PORT='0'
$env:DSH_AGY_WARMUP='0'
$env:DSH_AGY_DYNAMIC_MODELS='0'
$env:DSH_AGY_DOCTOR='0'
$env:DSH_AGY_NO_TUNNEL='1'
$env:DSH_AGY_BINARY="$testHome/no-real-agy.exe"
$env:DSH_AGY_LOCAL_HOME="$testHome/.agy"
$env:DSH_AGY_SESSION_STORE="$testHome/.dsh/host-store.json"
$env:DSH_AGY_ACP_COMMAND='node "'+(Join-Path $AcpSource 'antigravity-acp/test/mock-agy-acp.mjs').Replace('\','/')+'"'
$env:DSH_YULIA_LOCAL_FILE="$testHome/.dsh/yulia.json"
$env:DSH_GPT_LOCAL_FILE="$testHome/.dsh/gpt.json"
$env:NODE_OPTIONS=('--require="'+$base+'/host-isolate.cjs"').Replace('\','/')
Push-Location -LiteralPath $testHome
try {
$nodeFlags=@("--expose-gc")
if ($NoJit) { $nodeFlags += "--jitless" }
node @nodeFlags "$base/host.mjs" $Package $Repeat $SampleEvery
if($LASTEXITCODE){throw 'combined DSH tests did not pass'}
}finally{Pop-Location}
