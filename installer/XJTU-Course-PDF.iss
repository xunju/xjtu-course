#define AppName "XJTU Course PDF"
#ifndef AppVersion
  #error AppVersion must come from package.json via scripts/desktop-installer.mjs
#endif
#ifndef SourceDir
  #define SourceDir "..\dist\inno-build\win-unpacked"
#endif
#ifndef OutputDir
  #define OutputDir "..\dist"
#endif
#define AppExeName "XJTU Course PDF.exe"

[Setup]
AppId={{A7F5E5B4-36AC-4A89-9F1E-5C6A7C9A7F20}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=XJTU Course PDF Contributors
DefaultDirName={localappdata}\Programs\XJTU Course PDF
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
OutputDir={#OutputDir}
OutputBaseFilename=XJTU-Course-PDF-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
UninstallDisplayIcon={app}\{#AppExeName}
CloseApplications=no
RestartApplications=no
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autodesktop}\XJTU 课程 PDF"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"
Name: "{group}\XJTU 课程 PDF"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Start XJTU Course PDF"; Flags: postinstall nowait skipifsilent

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Locator, Services, Processes, Item, Http: Variant;
  I, Status: Integer;
  Response: String;
begin
  Result := '';
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Services := Locator.ConnectServer('', 'root\CIMV2');
    Processes := Services.ExecQuery('SELECT ExecutablePath FROM Win32_Process WHERE Name=''XJTU Course PDF.exe''');
    for I := 0 to Processes.Count - 1 do
    begin
      Item := Processes.ItemIndex(I);
      if not VarIsNull(Item.ExecutablePath) then
        if CompareText(Item.ExecutablePath, ExpandConstant('{app}\{#AppExeName}')) = 0 then
        begin
          Result := 'Finish active tasks and exit XJTU Course PDF before installing the update. No tasks have been stopped.';
          Exit;
        end;
    end;
  except
    Result := 'Unable to verify whether the desktop application is running. Close it and retry the installation.';
    Exit;
  end;
  try
    Http := CreateOleObject('WinHttp.WinHttpRequest.5.1');
    Http.SetTimeouts(1500, 1500, 1500, 1500);
    Http.Open('GET', 'http://127.0.0.1:8765/health', False);
    Http.Send('');
    Status := Http.Status;
  except
    { No local service is a normal first-install condition. }
    Exit;
  end;
  Response := Http.ResponseText;
  if (Status <> 200) or (Pos('"service":"xjtu-extension-server"', Response) = 0) then
  begin
    Result := 'Port 8765 is occupied by an unrecognized service. Close it before upgrading.';
    Exit;
  end;
  if Pos('"activeJobs":0', Response) = 0 then
  begin
    Result := 'The background service is busy or too old to verify safely. Finish all tasks before upgrading.';
    Exit;
  end;
  try
    Http.Open('POST', 'http://127.0.0.1:8765/shutdown', False);
    Http.Send('');
    if Http.Status <> 202 then
      Result := 'The background service refused to stop; application files have not been changed.'
    else
      Sleep(2000);
  except
    Result := 'Unable to stop the idle background service. Retry after closing the application.';
  end;
end;
