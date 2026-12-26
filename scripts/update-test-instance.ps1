param(
  [string]$SourceApp = 'D:\dev\cli\deepseek-harness\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked',
  [string]$CandidateDir = '',
  [string]$TestRoot = 'D:\dsh-build\portable-test',
  [int]$CdpPort = 9333,
  [switch]$DryRun
)
$common = Join-Path $PSScriptRoot 'update-production-instance.ps1'
& $common -SourceApp $SourceApp -CandidateDir $CandidateDir -ProdRoot $TestRoot -LogRoot 'D:\dsh-build' -Label 'test' -CdpPort $CdpPort -DryRun:$DryRun
exit $LASTEXITCODE
