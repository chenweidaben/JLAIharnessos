$env:PATH = "C:\Users\lenovo\.bun\bin;$env:PATH"
$env:DEMO_MODE = "1"
$env:DATABASE_URL = "postgres://postgres@127.0.0.1:5433/jlmedaios"
Set-Location $PSScriptRoot
& "C:\Users\lenovo\.bun\bin\bun.exe" run src/bff/server.ts
