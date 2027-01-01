# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya

function Get-PostgresTestPlan([string]$Profile) {
    switch ($Profile) {
        'Fresh' { 'tz_fresh','tz_miss','tz_success','tz_refresh' }
        'Upgrade' { 'tz_empty_upgrade' }
        'Contract' { 'identity::banking::bulk_import::bulk_contract' }
        'Rollback' { 'identity::banking::bulk_import::bulk_rollback' }
        'Local' { 'postgres_foundation','postgres_identity','postgres_banking' }
        default { 'postgres_foundation','postgres_identity','postgres_banking','paired_session_isolation' }
    }
}

function Get-PostgresTestDatabase([string]$TestName) {
    switch ($TestName) {
        'postgres_identity' { 'holotes_identity_test' }
        'postgres_banking' { 'holotes_banking_test' }
        default { 'holotes_foundation_test' }
    }
}

function Read-PostgresTestResult([string]$TestName, $Result) {
    $text = "$($Result.stdout)`n$($Result.stderr)"
    $tests = [regex]::Matches($text, '(?m)^test [^\r\n]+ \.\.\. [^\r\n]+')
    $summaries = [regex]::Matches($text, '(?m)^test result:[^\r\n]*')
    if ($Result.closed -isnot [bool] -or !$Result.closed -or $null -ne $Result.signal -or
        ($Result.code -isnot [int] -and $Result.code -isnot [long]) -or
        $tests.Count -ne 1 -or $summaries.Count -ne 1) { return }

    $test = $tests[0].Value
    $summary = $summaries[0].Value
    $tail = '0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$'
    $status = if ($Result.outcome -ceq 'passed' -and $Result.code -eq 0 -and
        $test -ceq "test $TestName ... ok" -and $summary -cmatch "^test result: ok\. 1 passed; 0 failed; $tail") {
        'passed'
    } elseif ($Result.outcome -ceq 'failed' -and $Result.code -eq 101 -and
        $test -ceq "test $TestName ... FAILED" -and $summary -cmatch "^test result: FAILED\. 0 passed; 1 failed; $tail") {
        'failed'
    } else { return }
    [ordered]@{ Status = $status; TestLine = $test; SummaryLine = $summary }
}
