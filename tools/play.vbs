' Pixel Tank Arena launcher.
' Double-click (or use the desktop shortcut) to start the local server if it is
' not already running, then open the game in the default browser.
' The server also hosts 联机对战 (WebSocket on the same port, listens on 0.0.0.0
' so other computers on the LAN can join with http://<your-ip>:<port>/).
'
' Usage:  wscript play.vbs [port] [/nobrowser]
'   port        default 8931
'   /nobrowser  only start/serve, do not open a browser (useful for testing)

Option Explicit

Dim fso, sh, arg, port, url, root, nodeExe, i, started, noBrowser, node, dbg, portNum, j, ch, okPort
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

port = "8931"
noBrowser = False
dbg = False
For Each arg In WScript.Arguments
  If LCase(arg) = "/nobrowser" Then
    noBrowser = True
  ElseIf LCase(arg) = "/debug" Then
    dbg = True
  ElseIf IsNumeric(arg) Then
    port = arg
  End If
  ' 其他参数一律忽略：Git Bash 之类的 shell 会把 /nobrowser 改写成 C:/... 路径，
  ' 旧写法会把这种路径当成端口，导致 CLng 类型不匹配
Next

' this script lives in <project>\tools\
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
' 防止被 Git Bash 之类的 shell 把参数改写成路径：端口必须是 1-65535 的数字
portNum = 8931
If IsNumeric(port) Then
  If CDbl(port) >= 1 And CDbl(port) <= 65535 Then portNum = CLng(CDbl(port))
End If
port = CStr(portNum)
url = "http://127.0.0.1:" & port & "/"
If dbg Then WScript.Echo "root=" & root & " url=" & url

If Not ServerUp(url) Then
  nodeExe = FindNode()
  If nodeExe = "" Then
    MsgBox "Node.js not found. Install Node.js or edit tools\play.vbs and set the node path manually.", 48, "Pixel Tank Arena"
    WScript.Quit 1
  End If
  sh.CurrentDirectory = root
  sh.Run Quote(nodeExe) & " " & Quote(root & "\tools\server.js") & " " & port, 0, False

  started = False
  For i = 1 To 60
    WScript.Sleep 200
    If ServerUp(url) Then
      started = True
      Exit For
    End If
  Next
  If Not started Then
    MsgBox "The game server did not start on port " & port & "." & vbCrLf & _
           "Try running it manually: node tools\server.js " & port, 48, "Pixel Tank Arena"
    WScript.Quit 1
  End If
End If

If Not noBrowser Then sh.Run url, 1, False
WScript.Quit 0

Function ServerUp(u)
  Dim req
  On Error Resume Next
  Set req = CreateObject("WinHttp.WinHttpRequest.5.1")
  req.SetTimeouts 400, 400, 400, 800
  req.Open "GET", u, False
  req.Send
  If Err.Number <> 0 Then
    Err.Clear
    ServerUp = False
    Exit Function
  End If
  ServerUp = (req.Status = 200)
  On Error GoTo 0
End Function

Function FindNode()
  Dim candidates, c
  candidates = Array( _
    "C:\Program Files\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\nodejs\node.exe", _
    sh.ExpandEnvironmentStrings("%APPDATA%") & "\npm\node.exe")
  FindNode = ""
  For Each c In candidates
    If fso.FileExists(c) Then
      FindNode = c
      Exit Function
    End If
  Next
  ' last resort: rely on PATH
  FindNode = "node"
End Function

Function Quote(s)
  Quote = """" & s & """"
End Function