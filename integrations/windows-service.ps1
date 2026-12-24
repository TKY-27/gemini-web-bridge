param(
    [Parameter(Mandatory)][ValidateSet('install', 'start', 'stop', 'remove')][string] $Operation,
    [Parameter(Mandatory)][string] $Node
)

$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = "Gemini Web Bridge $($user.User.Value)"
$description = 'Gemini Web Bridge per-user gateway'
if ($Operation -eq 'install') {
    $action = New-ScheduledTaskAction -Execute $Node -Argument 'serve.mjs' -WorkingDirectory $PSScriptRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
    $principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Description $description -Action $action `
        -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
    Write-Host "Registered $name for your next sign-in. To run now, use node integrations/windows.mjs service start."
    return
}

$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
if ($task.Description -ne $description -or $task.Actions.Count -ne 1 -or
    $task.Actions[0].WorkingDirectory -ne $PSScriptRoot -or $task.Actions[0].Arguments -ne 'serve.mjs') {
    throw "The task does not belong to this checkout. Check $name in Task Scheduler."
}
if ($Operation -eq 'start') {
    if ($task.Actions[0].Execute -ne $Node) { throw 'Node path changed. Remove and reinstall the task.' }
    if ($task.Principal.RunLevel -ne 'Limited' -or $task.Principal.LogonType -ne 'Interactive') {
        throw 'Unexpected task permissions. Check the task in Task Scheduler.'
    }
    Start-ScheduledTask -InputObject $task
} else {
    Stop-ScheduledTask -InputObject $task
    if ($Operation -eq 'remove') { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
}
