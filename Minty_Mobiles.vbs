Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

' Dynamically detect the current folder where Minty Mobiles is located
Dim currentDir
currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = currentDir

Function IsServerRunning()
    On Error Resume Next
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.open "GET", "http://localhost:8080/api/system/network", False
    http.setTimeouts 500, 500, 500, 500
    http.send
    If Err.Number = 0 And http.status = 200 Then
        IsServerRunning = True
    Else
        IsServerRunning = False
    End If
    On Error GoTo 0
End Function

If Not IsServerRunning() Then
    WshShell.Run "cmd /c node server.js", 0, False
    WScript.Sleep 1400
End If

Dim appCmd
If fso.FileExists("C:\Program Files\Google\Chrome\Application\chrome.exe") Then
    appCmd = """C:\Program Files\Google\Chrome\Application\chrome.exe"" --app=http://localhost:8080 --window-size=1480,940 --app-id=mintymobiles"
ElseIf fso.FileExists("C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe") Then
    appCmd = """C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"" --app=http://localhost:8080 --window-size=1480,940 --app-id=mintymobiles"
Else
    appCmd = "cmd /c start http://localhost:8080"
End If

WshShell.Run appCmd, 1, False
