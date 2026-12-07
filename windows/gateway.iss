; Visilant InSight-Gateway installer for Windows x64. package.ps1 compiles it from the staged bundle:
;
;   ISCC.exe /DAppRelease=v0-2026.12.05 /DAppNumber=202612051 /DAppVersion=2026.12.5.1 /DAppIsRelease=1 /DAppCommit=a1b2c3d
;            /DStage=<bundle folder> /DOutputDir=<output folder> /DOutputName=<file name>
;            /DCertificateSentences=<include printed by certificate-tool sentences> gateway.iss
;
; Installs, updates in place, repairs and uninstalls. The Windows work is done by
; install-steps.ps1; this script copies files and calls it. Gateway data in
; C:\ProgramData\Visilant is never part of the installer's files and is kept on uninstall.
; The one exception is the HTTPS certificate the person installs on the "Secure connection for
; phones" page: the gateway's own certificate tool writes it to the data folder's tls folder and
; switches config.json to it.
;
; Certificate switches, for silent installs (/SILENT, /VERYSILENT):
;   /CERTFILE="<file>"  install this certificate file; its password is read from the
;                       INSIGHT_GATEWAY_CERT_PASSWORD environment variable, never the command line
;   /KEEPCERTIFICATE    keep the installed certificate (the default when a valid one is installed)
;   /NOCERTIFICATE      development builds only: install without a certificate
; Exit codes besides Inno's own: 10 files installed but setup did not complete, 11 installed but
; the new certificate was not served and the previous one was put back, 12 installed but the
; installer could not confirm the new certificate within 3 minutes.

#ifndef AppRelease
  #error Compile with package.ps1, which passes AppRelease, AppNumber, AppVersion, AppIsRelease, AppCommit, Stage, OutputDir, OutputName and CertificateSentences.
#endif
#ifndef CertificateSentences
  #error Compile with package.ps1, which passes CertificateSentences.
#endif

#define SetupUrl "http://127.0.0.1:8081"

[Setup]
; Never change the AppId: Windows recognises an installed gateway, for updates, by it.
AppId={{0EC40DB0-60A9-4705-8926-8C730D8F18F4}
AppName=Visilant InSight-Gateway
AppVersion={#AppVersion}
; No version on the installer's own pages and messages: the release is shown at the end (finish
; page), in Windows' installed apps list, the status page and the support report.
AppVerName=Visilant InSight-Gateway
AppPublisher=Visilant
VersionInfoVersion={#AppVersion}
VersionInfoProductTextVersion={#AppRelease} ({#AppCommit})
VersionInfoCompany=Visilant
VersionInfoDescription=Visilant InSight-Gateway Setup
VersionInfoCopyright=Copyright (c) 2026 Visilant
; Windows' installed apps list it as "InSight-Gateway v0-2026.12.05", publisher Visilant, with the Visilant icon.
UninstallDisplayName=InSight-Gateway {#AppRelease}
UninstallDisplayIcon={app}\visilant.ico
DefaultDirName={commonpf64}\Visilant\InSight-Gateway
DisableWelcomePage=no
DisableDirPage=yes
DisableProgramGroupPage=yes
DirExistsWarning=no
UsePreviousAppDir=no
PrivilegesRequired=admin
; 64-bit mode: {commonpf64}, {sys} and the PowerShell started below are the 64-bit ones, so
; the scripts see C:\Program Files, not C:\Program Files (x86).
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
; install-steps.ps1 stops the gateway itself before any file is copied.
CloseApplications=no
RestartApplications=no
SetupLogging=yes
WizardStyle=modern
; Branding, made by branding\generate.cjs from the gateway's logo. Inno Setup picks the image
; that best fits the screen's scaling (100, 125, 150, 200 and 250%).
SetupIconFile=branding\visilant.ico
WizardImageFile=branding\wizard-202x386.png,branding\wizard-269x515.png,branding\wizard-336x643.png,branding\wizard-430x824.png,branding\wizard-534x1022.png
WizardSmallImageFile=branding\wizard-small-58.png,branding\wizard-small-77.png,branding\wizard-small-97.png,branding\wizard-small-124.png,branding\wizard-small-159.png
WizardImageBackColor=#3B69DB
Compression=lzma2/max
SolidCompression=yes
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}

[Messages]
; The welcome page shows the Visilant image and no release.
WelcomeLabel1=Welcome to Visilant InSight-Gateway Setup
WelcomeLabel2=This installs Visilant InSight-Gateway on this computer, or updates the one already installed.%n%nSettings, accounts and images waiting to be sent are kept.
; The title of the taskbar button and of every message box.
SetupAppTitle=Visilant InSight-Gateway Setup
UninstallAppTitle=Visilant InSight-Gateway Uninstall
ReadyLabel2a=Keep this computer on until the installer finishes. If the gateway is already installed, it stops during the installation and starts again at the end. Settings, accounts and images waiting to be sent are kept.
ReadyLabel2b=Keep this computer on until the installer finishes. If the gateway is already installed, it stops during the installation and starts again at the end. Settings, accounts and images waiting to be sent are kept.

[Files]
; node.exe and the certificate tool come first, in their own solid block: the installer unpacks
; them before the copy (Inspect and the certificate checks), and only this block is decompressed.
Source: "{#Stage}\runtime\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion
Source: "{#Stage}\certificate-tool.cjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\application\*"; DestDir: "{app}\application"; Flags: ignoreversion recursesubdirs createallsubdirs solidbreak
Source: "{#Stage}\runtime\*"; Excludes: "\node.exe"; DestDir: "{app}\runtime"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\run.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\firewall.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\firewall-sync.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\install-steps.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\install-decisions.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\release.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\verify-runtime.cjs"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\manifest.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\visilant.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\support-files.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\collect-support.ps1"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; Collects the logs and the state of this computer into a zip on the Desktop of whoever opens
; it, to email to Visilant support. Removed on uninstall.
Name: "{commondesktop}\Collect support files"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""{app}\collect-support.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\visilant.ico"; Comment: "Collect the gateway logs into a zip on the Desktop, to email to Visilant support"

[Registry]
; The release record. Written with the files, before the gateway starts, so a newer database
; schema is always recorded. Inno keeps registry values on uninstall unless told otherwise,
; so an older release cannot be installed over data a newer one left behind.
Root: HKLM64; Subkey: "SOFTWARE\Visilant\InSight-Gateway"; ValueType: string; ValueName: "Release"; ValueData: "{#AppRelease}"
Root: HKLM64; Subkey: "SOFTWARE\Visilant\InSight-Gateway"; ValueType: dword; ValueName: "ReleaseNumber"; ValueData: "{#AppNumber}"
Root: HKLM64; Subkey: "SOFTWARE\Visilant\InSight-Gateway"; ValueType: string; ValueName: "Commit"; ValueData: "{#AppCommit}"

[UninstallDelete]
; The program folder holds no data; anything the gateway left in it goes too.
Type: filesandordirs; Name: "{app}"

[Run]
Filename: "{#SetupUrl}"; Description: "Open Gateway Setup"; Flags: postinstall shellexec nowait skipifsilent runasoriginaluser; Check: OfferSetup
Filename: "{#SetupUrl}"; Description: "Open gateway status"; Flags: postinstall shellexec nowait skipifsilent runasoriginaluser; Check: OfferStatus


[Code]
{ The certificate tool's error sentences: CertificateSentence(Code), InstalledReason(Code) and
  NotServedReason(Code). Printed from the gateway's code at build time (package.ps1). }
#include CertificateSentences

const
  PasswordVariable = 'INSIGHT_GATEWAY_CERT_PASSWORD';

var
  Prepared: Boolean;    { the Prepare step stopped the gateway and allowed the copy }
  PostInstallRan: Boolean;
  Mode: String;         { Fresh, Update or Reinstall, from the Prepare step }
  Repairs: String;      { what Prepare found damaged, one per line }
  Configured: Boolean;  { the Configure step succeeded }
  ConfigureText: String;
  StatusPage: TOutputMarqueeProgressWizardPage;  { shown while a step runs before the copy }
  StatusTarget: Integer; { where a step's progress goes: 0 nowhere, 1 StatusPage, 2 the installing page }

  { Inspect, run once when the welcome page's Next is clicked (or at the start of a silent install). }
  Inspected: Boolean;
  InspectRefusal: String;
  InspectMode: String;      { what Prepare is expected to decide: Fresh, Update or Reinstall }
  SiteConfigured: Boolean;  { config.json exists: Gateway Setup has run }
  CertState: String;        { valid, none or invalid }
  CertInstalledText: String;{ "issued by ..., serial ..., installed ..." or the reason it can't be used }
  CertPageMode: String;     { KeepOrReplace, Required or RequiredWithReason }
  CertAllowSkip: Boolean;   { a development build may continue without a certificate }
  CertSwitchChoice: String; { Install, Keep, None or Page, from the command-line switches }

  { What happens to the certificate: keep (nothing changes), install (CertFilePath), none. }
  CertChoice: String;
  CertFilePath: String;
  CertFileSha256: String;   { the file's SHA-256 from the check; Stage compares it }
  CertSerial: String;
  CertPassword: String;     { held in memory only until the installer ends; never logged or written }

  { After Configure. }
  CertOutcome: String;      { none, staged, done, rolled_back <code> <reason>, unknown }
  HttpsPort: String;        { 0 when phones have no HTTPS address }
  Addresses: TArrayOfString;

  RefusedPage: TOutputMsgWizardPage;
  AlreadyPage: TOutputMsgWizardPage;
  CertPage: TWizardPage;
  CertIntro, CertInstalled, FileLabel, PasswordLabel, PasswordNote, CertError: TNewStaticText;
  KeepRadio, ReplaceRadio: TNewRadioButton;
  FileEdit: TNewEdit;
  BrowseButton: TNewButton;
  PasswordEdit: TPasswordEdit;
  SkipCheck: TNewCheckBox;

function SetEnvironmentVariable(lpName: String; lpValue: String): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';
function GetTickCount: DWord;
  external 'GetTickCount@kernel32.dll stdcall';

procedure ShowStatus(const Text: String);
begin
  if StatusTarget = 1 then
  begin
    StatusPage.SetText(Text, '');
    StatusPage.Animate;
  end
  else if StatusTarget = 2 then
  begin
    WizardForm.StatusLabel.Caption := Text;
    WizardForm.FilenameLabel.Caption := '';
  end;
end;

{ Every line a step prints goes to Setup's log; "STATUS: <text>" lines are also shown, so
  the installer never looks frozen while a step works. }
procedure StepOutput(const S: String; const Error, FirstLine: Boolean);
begin
  Log('Step output: ' + S);
  if not Error and (Copy(S, 1, 8) = 'STATUS: ') then
    ShowStatus(Copy(S, 9, Length(S)));
end;

function PowerShell: String;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
end;

function IsResultLine(const Line: String): Boolean;
begin
  Result := (Copy(Line, 1, 12) = 'certificate ') or (Copy(Line, 1, 6) = 'https ') or
    (Copy(Line, 1, 8) = 'address ');
end;

{ The messages of a step's result, without the machine-read lines (certificate, https, address). }
function JoinLines(const Lines: TArrayOfString; First: Integer): String;
var
  I: Integer;
begin
  Result := '';
  for I := First to GetArrayLength(Lines) - 1 do
    if (Trim(Lines[I]) <> '') and not IsResultLine(Lines[I]) then
    begin
      if Result <> '' then Result := Result + #13#10;
      Result := Result + Lines[I];
    end;
end;

{ The value of the first result line starting with Prefix, or ''. }
function ResultValue(const Lines: TArrayOfString; const Prefix: String): String;
var
  I: Integer;
begin
  Result := '';
  for I := 1 to GetArrayLength(Lines) - 1 do
    if Copy(Lines[I], 1, Length(Prefix)) = Prefix then
    begin
      Result := Copy(Lines[I], Length(Prefix) + 1, Length(Lines[I]));
      Exit;
    end;
end;

{ Splits off the text before the first Separator. }
function NextField(var S: String; const Separator: String): String;
var
  P: Integer;
begin
  P := Pos(Separator, S);
  if P = 0 then
  begin
    Result := S;
    S := '';
  end
  else
  begin
    Result := Copy(S, 1, P - 1);
    S := Copy(S, P + Length(Separator), Length(S));
  end;
end;

{ The text after the last space: "rolled_back not_served timeout" -> "timeout". }
function LastWord(S: String): String;
begin
  Result := '';
  while S <> '' do Result := NextField(S, ' ');
end;

{ Runs one install-steps.ps1 step, hidden. Returns its exit code: 0 done, 1 refused, 2 failed.
  Lines[0] is the outcome, the other lines are the messages to show. The step's output is
  read while it runs (StepOutput); the window keeps repainting while it waits. }
function RunStep(const ScriptDir, Step, Extra: String; var Lines: TArrayOfString): Integer;
var
  ResultFile, Params: String;
  Code: Integer;
  Started: Boolean;
begin
  ResultFile := AddBackslash(GetTempDir) + 'insight-gateway-step.txt';
  DeleteFile(ResultFile);
  Params := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + AddBackslash(ScriptDir) +
    'install-steps.ps1" -Step ' + Step + ' -ResultFile "' + ResultFile + '" ' + Extra;
  Log('Running step ' + Step);
  try
    Started := ExecAndLogOutput(PowerShell, Params, '', SW_HIDE, ewWaitUntilTerminated, Code, @StepOutput);
  except
    { Reading the output could not be set up (very rare): run the step without progress. }
    Log('Step output not available: ' + GetExceptionMessage);
    Started := Exec(PowerShell, Params, '', SW_HIDE, ewWaitUntilTerminated, Code);
  end;
  if not Started then
  begin
    SetArrayLength(Lines, 2);
    Lines[0] := 'Failed';
    Lines[1] := 'Windows PowerShell could not be started: ' + SysErrorMessage(Code);
    Result := 2;
    Exit;
  end;
  if not LoadStringsFromFile(ResultFile, Lines) or (GetArrayLength(Lines) = 0) then
  begin
    SetArrayLength(Lines, 2);
    Lines[0] := 'Failed';
    Lines[1] := 'The ' + Step + ' step ended without a result (exit code ' + IntToStr(Code) +
      '). See the install log in C:\ProgramData\Visilant\logs.';
    if Code = 0 then Code := 2;
  end;
  DeleteFile(ResultFile);
  Log('Step ' + Step + ' exit code ' + IntToStr(Code) + ': ' + JoinLines(Lines, 0));
  Result := Code;
end;

function BuildArgs: String;
begin
  Result := '-BuildName "{#AppRelease}" -BuildNumber {#AppNumber}';
#if AppIsRelease == "1"
  Result := Result + ' -BuildIsRelease';
#endif
end;

function IsReleaseBuild: Boolean;
begin
#if AppIsRelease == "1"
  Result := True;
#else
  Result := False;
#endif
end;

function HasSwitch(const Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then Result := True;
end;

function CertFileSwitch: String;
begin
  Result := Trim(ExpandConstant('{param:CERTFILE|}'));
end;

{ The steps and the certificate tool, unpacked once to the temporary folder. node.exe and the tool
  are in their own solid block ([Files]), so this does not decompress the whole program. }
procedure UnpackTools;
var
  Started: DWord;
begin
  if FileExists(ExpandConstant('{tmp}\certificate-tool.cjs')) then Exit;
  Started := GetTickCount;
  ExtractTemporaryFile('install-steps.ps1');
  ExtractTemporaryFile('install-decisions.ps1');
  ExtractTemporaryFile('release.ps1');
  ExtractTemporaryFile('firewall.ps1');
  ExtractTemporaryFile('support-files.ps1');
  ExtractTemporaryFile('node.exe');
  ExtractTemporaryFile('certificate-tool.cjs');
  Log('Unpacked node.exe and the certificate tool in ' + IntToStr(GetTickCount - Started) + ' ms');
end;

function ToolArgs: String;
begin
  Result := ' -Node "' + ExpandConstant('{tmp}\node.exe') + '" -CertificateTool "' +
    ExpandConstant('{tmp}\certificate-tool.cjs') + '"';
end;

{ Inspect (read only): what the computer holds, which certificate is installed, which certificate
  page to show. Returns '' or the refusal to show. }
function RunInspect: String;
var
  Lines: TArrayOfString;
  Extra, Certificate, Page, Field, Serial, Issuer, Installed: String;
  Code: Integer;
begin
  Result := InspectRefusal;
  if Inspected then Exit;
  { Shown before unpacking node.exe, which takes several seconds, so the window does not look
    stuck after Next. }
  if not WizardSilent then
  begin
    StatusPage.SetText('Checking this computer...', 'This takes about 15 seconds.');
    StatusPage.Show;
    StatusTarget := 1;
  end;
  UnpackTools;
  Extra := BuildArgs + ToolArgs;
  if CertFileSwitch <> '' then Extra := Extra + ' -CertFileGiven';
  if HasSwitch('/KEEPCERTIFICATE') then Extra := Extra + ' -KeepCertificate';
  if HasSwitch('/NOCERTIFICATE') then Extra := Extra + ' -NoCertificate';
  if WizardSilent then Extra := Extra + ' -Silent';
  try
    Code := RunStep(ExpandConstant('{tmp}'), 'Inspect', Extra, Lines);
  finally
    StatusTarget := 0;
    if not WizardSilent then StatusPage.Hide;
  end;
  Inspected := True;
  if Code <> 0 then
  begin
    InspectRefusal := JoinLines(Lines, 1);
    if InspectRefusal = '' then InspectRefusal := 'The installer could not check this computer. See the install log in C:\ProgramData\Visilant\logs.';
    Result := InspectRefusal;
    Exit;
  end;
  InspectMode := Trim(Lines[0]);
  SiteConfigured := (GetArrayLength(Lines) > 2) and (Trim(Lines[2]) = 'configured');
  Certificate := ResultValue(Lines, 'certificate ');
  CertState := NextField(Certificate, #9);
  if CertState = 'valid' then
  begin
    Serial := NextField(Certificate, #9);
    Issuer := NextField(Certificate, #9);
    Installed := NextField(Certificate, #9);
    CertInstalledText := 'Installed certificate: issued by ' + Issuer + ', serial ' + Serial + ', installed ' + Installed + '.';
  end
  else if CertState = 'invalid' then
    CertInstalledText := 'The installed certificate can''t be used: ' + InstalledReason(Trim(Certificate)) + '.'
  else
    CertInstalledText := '';
  Page := '';
  for Code := 1 to GetArrayLength(Lines) - 1 do
    if Copy(Lines[Code], 1, 5) = 'page ' then Page := Copy(Lines[Code], 6, Length(Lines[Code]));
  CertPageMode := NextField(Page, ' ');
  CertAllowSkip := Trim(Page) = 'skip';
  CertSwitchChoice := '';
  for Code := 1 to GetArrayLength(Lines) - 1 do
    if Copy(Lines[Code], 1, 7) = 'choice ' then CertSwitchChoice := Trim(Copy(Lines[Code], 8, Length(Lines[Code])));
  Log('Inspect: ' + InspectMode + ', certificate ' + CertState + ', page ' + CertPageMode + ', switches ' + CertSwitchChoice);
end;

{ Runs the certificate tool's check on a file. The password goes in the environment for the
  tool's lifetime only. Returns '' when it passed (sets CertFileSha256, CertSerial; Installed
  when this certificate is already installed), otherwise the code (or 'tool'). }
function CheckCertificateFile(const FileName, Password: String; SetPassword: Boolean; var Installed: Boolean): String;
var
  Output: TExecOutput;
  Code: Integer;
  Line, Kind: String;
  Started: DWord;
begin
  Installed := False;
  Started := GetTickCount;
  if SetPassword then SetEnvironmentVariable(PasswordVariable, Password);
  try
    if not ExecAndCaptureOutput(ExpandConstant('{tmp}\node.exe'),
      '"' + ExpandConstant('{tmp}\certificate-tool.cjs') + '" check "' + FileName + '"', '',
      SW_HIDE, ewWaitUntilTerminated, Code, Output) then
      Code := 2;
  finally
    if SetPassword then SetEnvironmentVariable(PasswordVariable, '');
  end;
  Line := '';
  if GetArrayLength(Output.StdOut) > 0 then Line := Trim(Output.StdOut[0]);
  { The file's name only, and the result without hashes. }
  Log('Certificate check of ' + ExtractFileName(FileName) + ': exit ' + IntToStr(Code) + ', ' +
    Copy(Line, 1, 32) + ' (' + IntToStr(GetTickCount - Started) + ' ms)');
  Kind := NextField(Line, ' ');
  if (Code = 0) and ((Kind = 'OK') or (Kind = 'INSTALLED')) then
  begin
    Installed := Kind = 'INSTALLED';
    CertSerial := NextField(Line, ' ');
    Kind := NextField(Line, ' ');  { the certificate's hash, not needed here }
    CertFileSha256 := Trim(Line);
    Result := '';
  end
  else if (Code = 1) and (Kind = 'ERROR') then
    Result := Trim(Line)
  else
    Result := 'tool';
end;

{ A silent install: what the pages do, from the switches. Returns '' or why it stops. }
function SilentCertificate: String;
var
  Installed: Boolean;
  Failure: String;
begin
  Result := RunInspect;
  if Result <> '' then Exit;
  if CertSwitchChoice = 'Install' then
  begin
    CertFilePath := CertFileSwitch;
    { The password is already in the environment: the caller set it. }
    Failure := CheckCertificateFile(CertFilePath, '', False, Installed);
    if Failure <> '' then
    begin
      Result := 'The certificate could not be installed: ' + CertificateSentence(Failure) + ' Nothing was changed.';
      Exit;
    end;
    if Installed then CertChoice := 'keep' else CertChoice := 'install';
  end
  else if CertSwitchChoice = 'Keep' then
    CertChoice := 'keep'
  else if CertSwitchChoice = 'None' then
    CertChoice := 'none'
  else
    Result := 'The installer could not decide what to do with the certificate. See the install log in C:\ProgramData\Visilant\logs.';
end;

{ --- The "Secure connection for phones" page ------------------------------------------- }

procedure UpdateCertificateFields;
var
  Enabled: Boolean;
begin
  Enabled := not ((CertPageMode = 'KeepOrReplace') and KeepRadio.Checked) and not SkipCheck.Checked;
  FileLabel.Enabled := Enabled;
  FileEdit.Enabled := Enabled;
  BrowseButton.Enabled := Enabled;
  PasswordLabel.Enabled := Enabled;
  PasswordEdit.Enabled := Enabled;
  PasswordNote.Enabled := Enabled;
end;

procedure CertificateChoiceClick(Sender: TObject);
begin
  CertError.Caption := '';
  UpdateCertificateFields;
end;

procedure BrowseClick(Sender: TObject);
var
  FileName: String;
begin
  FileName := FileEdit.Text;
  if GetOpenFileName('Choose the certificate file Visilant sent', FileName, ExpandConstant('{userdocs}\..\Downloads'),
    'Certificate files (*.p12;*.pfx)|*.p12;*.pfx|All files (*.*)|*.*', 'p12') then
    FileEdit.Text := FileName;
end;

function NewLabel(const Caption: String; Top: Integer): TNewStaticText;
begin
  Result := TNewStaticText.Create(CertPage);
  Result.Parent := CertPage.Surface;
  Result.Caption := Caption;
  Result.AutoSize := False;
  Result.WordWrap := True;
  Result.Left := 0;
  Result.Top := Top;
  Result.Width := CertPage.SurfaceWidth;
  Result.AdjustHeight;
end;

procedure CreateCertificatePage;
var
  Top: Integer;
begin
  CertPage := CreateCustomPage(AlreadyPage.ID, 'Secure connection for phones',
    'Install the certificate Visilant sent for this gateway.');
  CertIntro := NewLabel('Phones send patient images to this gateway over a secure, encrypted connection. ' +
    'For that, this gateway needs its own certificate from Visilant. Visilant sent you two things separately: ' +
    'a certificate file (it ends in .p12 or .pfx) and its password.', 0);
  Top := CertIntro.Top + CertIntro.Height + ScaleY(8);
  CertInstalled := NewLabel(' ', Top);
  Top := CertInstalled.Top + CertInstalled.Height + ScaleY(6);

  KeepRadio := TNewRadioButton.Create(CertPage);
  KeepRadio.Parent := CertPage.Surface;
  KeepRadio.Caption := 'Keep the installed certificate';
  KeepRadio.Top := Top;
  KeepRadio.Width := CertPage.SurfaceWidth;
  KeepRadio.Checked := True;
  KeepRadio.OnClick := @CertificateChoiceClick;
  ReplaceRadio := TNewRadioButton.Create(CertPage);
  ReplaceRadio.Parent := CertPage.Surface;
  ReplaceRadio.Caption := 'Replace it with a new certificate file';
  ReplaceRadio.Top := KeepRadio.Top + KeepRadio.Height + ScaleY(4);
  ReplaceRadio.Width := CertPage.SurfaceWidth;
  ReplaceRadio.OnClick := @CertificateChoiceClick;
  Top := ReplaceRadio.Top + ReplaceRadio.Height + ScaleY(8);

  FileLabel := NewLabel('Certificate file:', Top);
  FileEdit := TNewEdit.Create(CertPage);
  FileEdit.Parent := CertPage.Surface;
  FileEdit.Top := FileLabel.Top + FileLabel.Height + ScaleY(2);
  FileEdit.Width := CertPage.SurfaceWidth - ScaleX(90);
  BrowseButton := TNewButton.Create(CertPage);
  BrowseButton.Parent := CertPage.Surface;
  BrowseButton.Caption := 'Browse...';
  BrowseButton.Left := CertPage.SurfaceWidth - ScaleX(80);
  BrowseButton.Top := FileEdit.Top - ScaleY(1);
  BrowseButton.Width := ScaleX(80);
  BrowseButton.Height := FileEdit.Height + ScaleY(2);
  BrowseButton.OnClick := @BrowseClick;
  Top := FileEdit.Top + FileEdit.Height + ScaleY(6);

  PasswordLabel := NewLabel('Certificate password:', Top);
  PasswordEdit := TPasswordEdit.Create(CertPage);
  PasswordEdit.Parent := CertPage.Surface;
  PasswordEdit.Top := PasswordLabel.Top + PasswordLabel.Height + ScaleY(2);
  PasswordEdit.Width := CertPage.SurfaceWidth - ScaleX(90);
  PasswordNote := NewLabel('This is the password Visilant sent with the file, not a Windows or gateway password.',
    PasswordEdit.Top + PasswordEdit.Height + ScaleY(2));
  Top := PasswordNote.Top + PasswordNote.Height + ScaleY(4);

  SkipCheck := TNewCheckBox.Create(CertPage);
  SkipCheck.Parent := CertPage.Surface;
  SkipCheck.Caption := 'Continue without a certificate (development build)';
  SkipCheck.Top := Top;
  SkipCheck.Width := CertPage.SurfaceWidth;
  SkipCheck.OnClick := @CertificateChoiceClick;
  Top := SkipCheck.Top + SkipCheck.Height + ScaleY(4);

  CertError := NewLabel('', Top);
  CertError.Font.Color := clRed;
  CertError.Height := ScaleY(40);
end;

{ Lays the page out for what Inspect found. }
procedure PrepareCertificatePage;
var
  Shift: Integer;
begin
  CertInstalled.Caption := CertInstalledText;
  CertInstalled.Visible := CertInstalledText <> '';
  KeepRadio.Visible := CertPageMode = 'KeepOrReplace';
  ReplaceRadio.Visible := CertPageMode = 'KeepOrReplace';
  SkipCheck.Visible := CertAllowSkip;
  if not SkipCheck.Visible then SkipCheck.Checked := False;
  { /NOCERTIFICATE on a development build ticks the box; /CERTFILE fills in the file. }
  if CertAllowSkip and HasSwitch('/NOCERTIFICATE') and (FileEdit.Text = '') then SkipCheck.Checked := True;
  if (FileEdit.Text = '') and (CertFileSwitch <> '') then
  begin
    FileEdit.Text := CertFileSwitch;
    if CertPageMode = 'KeepOrReplace' then ReplaceRadio.Checked := True;
  end;
  { Without the keep/replace choice the file fields move up into its place. }
  if CertPageMode = 'KeepOrReplace' then Shift := 0 else Shift := ReplaceRadio.Top + ReplaceRadio.Height - KeepRadio.Top + ScaleY(4);
  FileLabel.Top := ReplaceRadio.Top + ReplaceRadio.Height + ScaleY(8) - Shift;
  FileEdit.Top := FileLabel.Top + FileLabel.Height + ScaleY(2);
  BrowseButton.Top := FileEdit.Top - ScaleY(1);
  PasswordLabel.Top := FileEdit.Top + FileEdit.Height + ScaleY(6);
  PasswordEdit.Top := PasswordLabel.Top + PasswordLabel.Height + ScaleY(2);
  PasswordNote.Top := PasswordEdit.Top + PasswordEdit.Height + ScaleY(2);
  SkipCheck.Top := PasswordNote.Top + PasswordNote.Height + ScaleY(4);
  if SkipCheck.Visible then CertError.Top := SkipCheck.Top + SkipCheck.Height + ScaleY(4)
  else CertError.Top := SkipCheck.Top;
  UpdateCertificateFields;
end;

function ShowCertificateError(const Code: String): Boolean;
begin
  Result := False;
  CertError.Caption := CertificateSentence(Code);
  if Code = 'wrong_password' then
  begin
    PasswordEdit.Text := '';
    WizardForm.ActiveControl := PasswordEdit;
  end
  else
  begin
    PasswordEdit.Text := '';
    WizardForm.ActiveControl := FileEdit;
  end;
end;

{ Next on the certificate page. Nothing is installed until the file passes. }
function CheckCertificatePage: Boolean;
var
  Failure: String;
  Installed: Boolean;
begin
  Result := True;
  CertError.Caption := '';
  if (CertPageMode = 'KeepOrReplace') and KeepRadio.Checked then
  begin
    CertChoice := 'keep';
    Exit;
  end;
  if SkipCheck.Visible and SkipCheck.Checked then
  begin
    CertChoice := 'none';
    Exit;
  end;
  if Trim(FileEdit.Text) = '' then
  begin
    Result := ShowCertificateError('file_missing');
    Exit;
  end;
  if PasswordEdit.Text = '' then
  begin
    Result := ShowCertificateError('password_missing');
    Exit;
  end;
  CertError.Font.Color := clWindowText;
  CertError.Caption := 'Checking the certificate...';
  WizardForm.NextButton.Enabled := False;
  try
    Failure := CheckCertificateFile(Trim(FileEdit.Text), PasswordEdit.Text, True, Installed);
  finally
    WizardForm.NextButton.Enabled := True;
    CertError.Font.Color := clRed;
    CertError.Caption := '';
  end;
  if Failure <> '' then
  begin
    Result := ShowCertificateError(Failure);
    Exit;
  end;
  CertFilePath := Trim(FileEdit.Text);
  if Installed then
  begin
    CertChoice := 'keep';
    SuppressibleMsgBox('This certificate is already installed. It is kept.', mbInformation, MB_OK, IDOK);
  end
  else
  begin
    CertChoice := 'install';
    CertPassword := PasswordEdit.Text;
    SuppressibleMsgBox('Certificate checked: issued by Visilant for this gateway (serial ' + CertSerial + ').',
      mbInformation, MB_OK, IDOK);
  end;
end;

{ --- Wizard ----------------------------------------------------------------------------- }

procedure InitializeWizard;
begin
  StatusPage := CreateOutputMarqueeProgressPage('Preparing to install',
    'Checking this computer before the files are copied.');
  RefusedPage := CreateOutputMsgPage(wpWelcome, 'This computer cannot be installed on',
    'Nothing was changed.', '');
  AlreadyPage := CreateOutputMsgPage(RefusedPage.ID, 'Gateway already installed',
    'Visilant InSight-Gateway will be updated.',
    'Visilant InSight-Gateway is already installed on this computer. It will be updated. ' +
    'Settings, accounts and images waiting to be sent are kept.');
  CreateCertificatePage;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  { A silent install decides the certificate from the switches (SilentCertificate) and reports a
    refusal from PrepareToInstall (exit code 7). Its pages would only stop it with exit code 1:
    the certificate page has no file to check, and the refusal page has no way on. }
  if WizardSilent and ((PageID = CertPage.ID) or (PageID = RefusedPage.ID)) then Result := True
  else if PageID = RefusedPage.ID then Result := InspectRefusal = ''
  else if PageID = AlreadyPage.ID then Result := InspectMode <> 'Update';
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Text: String;
  I: Integer;
begin
  if CurPageID = RefusedPage.ID then
  begin
    RefusedPage.MsgLabel.Caption := InspectRefusal;
    WizardForm.NextButton.Enabled := False;
    WizardForm.BackButton.Enabled := False;
    Exit;
  end;
  if CurPageID = CertPage.ID then
  begin
    PrepareCertificatePage;
    Exit;
  end;
  if CurPageID <> wpFinished then Exit;
  if not Configured then
    Text := 'The Visilant InSight-Gateway files are installed, but setup did not complete.' + #13#10#13#10 + ConfigureText
  else if CertOutcome = 'unknown' then
    Text := 'Visilant InSight-Gateway is installed, but the installer could not confirm that the new certificate ' +
      'is in use. Open Gateway Setup on this computer (http://127.0.0.1:8081) to see the installed certificate. ' +
      'If it shows the previous one, send the support report to Visilant.'
  else
  begin
    if Mode = 'Update' then
    begin
      Text := 'Visilant InSight-Gateway is updated to {#AppRelease} and running.';
      if Repairs <> '' then Text := Text + #13#10#13#10 + 'Repaired:' + #13#10 + Repairs;
    end
    else if Mode = 'Reinstall' then
      Text := 'Visilant InSight-Gateway {#AppRelease} is installed and running, with the settings, accounts and ' +
        'waiting images that were kept on this computer.'
    else
      Text := 'Visilant InSight-Gateway {#AppRelease} is installed and running. Continue in Gateway Setup to ' +
        'connect the hospital systems and the phone.';
    if Copy(CertOutcome, 1, 12) = 'rolled_back ' then
    begin
      Text := Text + #13#10#13#10 + 'The gateway is running with its previous settings, but the new certificate could not be used (' +
        NotServedReason(LastWord(CertOutcome)) +
        '). Send the support report to Visilant.';
    end;
    if (HttpsPort <> '') and (HttpsPort <> '0') then
      for I := 0 to GetArrayLength(Addresses) - 1 do
        if SiteConfigured then
          Text := Text + #13#10#13#10 + 'Phones connect to this gateway at https://' + Addresses[I] + ':' + HttpsPort + '.'
        else
          Text := Text + #13#10#13#10 + 'After Gateway Setup, phones connect to this gateway at https://' + Addresses[I] + ':' + HttpsPort + '.';
  end;
  WizardForm.FinishedLabel.Caption := Text;
  { A longer text would cover the checkbox below it. }
  WizardForm.FinishedLabel.AdjustHeight;
  WizardForm.RunList.Top := WizardForm.FinishedLabel.Top + WizardForm.FinishedLabel.Height + ScaleY(12);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = wpWelcome then
    RunInspect
  else if CurPageID = CertPage.ID then
    Result := CheckCertificatePage;
end;

function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  if CertChoice = 'install' then
    Result := 'The certificate ' + ExtractFileName(CertFilePath) + ' will be installed.'
  else if CertChoice = 'none' then
    Result := 'No certificate will be installed (development build). Phones with a QA or release app cannot connect.'
  else
    Result := 'The installed certificate is kept.';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Lines: TArrayOfString;
  Extra, Line: String;
  Code: Integer;
begin
  UnpackTools;
  if WizardSilent then
  begin
    Result := SilentCertificate;
    if Result <> '' then Exit;
  end
  else if InspectRefusal <> '' then
  begin
    Result := InspectRefusal;
    Exit;
  end;
  Extra := BuildArgs;
  StatusPage.SetText('Checking the installed gateway...', '');
  StatusPage.Show;
  StatusTarget := 1;
  try
    Code := RunStep(ExpandConstant('{tmp}'), 'Prepare', Extra, Lines);
    if Code = 0 then
    begin
      Prepared := True;
      Mode := Trim(Lines[0]);
      Repairs := JoinLines(Lines, 1);
      if CertChoice = 'install' then
      begin
        { The password is in the environment for the Stage step only (a silent install's caller
          set it already). }
        if not WizardSilent then SetEnvironmentVariable(PasswordVariable, CertPassword);
        try
          Code := RunStep(ExpandConstant('{tmp}'), 'Stage', Extra + ToolArgs + ' -CertificateFile "' +
            CertFilePath + '" -CertificateSha256 ' + CertFileSha256, Lines);
        finally
          if not WizardSilent then SetEnvironmentVariable(PasswordVariable, '');
        end;
        Line := '';
        if GetArrayLength(Lines) > 1 then Line := Trim(Lines[1]);
        if Code <> 0 then
        begin
          { Stage started the gateway again. }
          Prepared := False;
          if Copy(Line, 1, 6) = 'ERROR ' then Line := Copy(Line, 7, Length(Line)) else Line := 'tool';
          Result := 'The certificate could not be installed: ' + CertificateSentence(Line) +
            ' Nothing was changed, and the gateway was started again.';
          Exit;
        end;
        if Copy(Line, 1, 10) = 'INSTALLED ' then CertChoice := 'keep';
      end;
    end;
  finally
    StatusTarget := 0;
    StatusPage.Hide;
  end;
  if Code = 0 then
    Result := ''
  else
  begin
    Result := JoinLines(Lines, 1);
    { An empty result would let the installation go ahead. }
    if Result = '' then Result := 'The installer could not check this computer. See the install log in C:\ProgramData\Visilant\logs.';
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Lines: TArrayOfString;
  Extra: String;
  I, Count: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    PostInstallRan := True;
    { The file copy is done; show the Configure step's progress on the installing page. }
    WizardForm.ProgressGauge.Style := npbstMarquee;
    StatusTarget := 2;
    ShowStatus('Setting up the gateway...');
    { The installer's own log, copied into the logs folder so it outlasts %TEMP% cleanup. }
    Extra := '-SetupLog "' + ExpandConstant('{log}') + '"';
    if CertChoice = 'install' then Extra := Extra + ' -CommitCertificate';
    try
      Configured := RunStep(ExpandConstant('{app}'), 'Configure', Extra, Lines) = 0;
    finally
      StatusTarget := 0;
      WizardForm.ProgressGauge.Style := npbstNormal;
    end;
    ConfigureText := JoinLines(Lines, 1);
    CertOutcome := ResultValue(Lines, 'certificate ');
    HttpsPort := ResultValue(Lines, 'https ');
    Count := 0;
    SetArrayLength(Addresses, 0);
    for I := 1 to GetArrayLength(Lines) - 1 do
      if Copy(Lines[I], 1, 8) = 'address ' then
      begin
        SetArrayLength(Addresses, Count + 1);
        Addresses[Count] := Copy(Lines[I], 9, Length(Lines[I]));
        Count := Count + 1;
      end;
    Log('Certificate after Configure: ' + CertOutcome);
    if not Configured then
      SuppressibleMsgBox('The Visilant InSight-Gateway files are installed, but setup did not complete.' + #13#10#13#10 +
        ConfigureText, mbError, MB_OK, IDOK);
  end;
end;

function OfferSetup: Boolean;
begin
  Result := Configured and not SiteConfigured;
end;

function OfferStatus: Boolean;
begin
  Result := Configured and SiteConfigured;
end;

{ Setup's exit code: 10 when the files were installed but the Configure step failed, 11 when the
  new certificate was not served and the previous one was put back, 12 when the installer could
  not confirm the new certificate in time. A script that ran the installer does not report
  success unless the gateway serves what it installed. }
function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if PostInstallRan and not Configured then Result := 10
  else if Copy(CertOutcome, 1, 12) = 'rolled_back ' then Result := 11
  else if CertOutcome = 'unknown' then Result := 12;
end;

{ Cancelled (or aborted on a file in use) after Prepare stopped the gateway: start it again
  and tell the person, instead of leaving it stopped until someone notices. }
procedure DeinitializeSetup;
var
  Lines: TArrayOfString;
  Code: Integer;
begin
  CertPassword := '';
  if Prepared and not PostInstallRan then
  begin
    Code := RunStep(ExpandConstant('{tmp}'), 'Resume', '', Lines);
    Log('Resume step exit code ' + IntToStr(Code));
    if JoinLines(Lines, 1) = '' then
    begin
      SetArrayLength(Lines, 2);
      Lines[1] := 'The installation was cancelled. Run the installer again to finish.';
    end;
    SuppressibleMsgBox(JoinLines(Lines, 1), mbInformation, MB_OK, IDOK);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Lines: TArrayOfString;
begin
  if CurUninstallStep = usUninstall then
    if RunStep(ExpandConstant('{app}'), 'Uninstall', '', Lines) <> 0 then
      SuppressibleMsgBox(JoinLines(Lines, 1), mbError, MB_OK, IDOK);
end;
