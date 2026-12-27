; Lists NeoRead under "Open with" for PDF and EPUB. The builder's own file
; associations also set each extension's default type and leave it dangling
; after uninstall, so only ProgIDs and OpenWithProgids are written here; users
; choose the default app in Windows.

!macro neoreadRegisterType EXT PROGID DESCRIPTION
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}" "" "${DESCRIPTION}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\${PROGID}\shell\open\command" "" '"$appExe" "%1"'
  WriteRegNone SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "${PROGID}"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\SupportedTypes" ".${EXT}" ""
!macroend

!macro neoreadUnregisterType EXT PROGID
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "${PROGID}"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\${PROGID}"
!macroend

!macro customInstall
  !insertmacro neoreadRegisterType "pdf" "NeoRead.pdf" "PDF Document"
  !insertmacro neoreadRegisterType "epub" "NeoRead.epub" "EPUB Book"
  WriteRegStr SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}\shell\open\command" "" '"$appExe" "%1"'
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  !insertmacro neoreadUnregisterType "pdf" "NeoRead.pdf"
  !insertmacro neoreadUnregisterType "epub" "NeoRead.epub"
  DeleteRegKey SHELL_CONTEXT "Software\Classes\Applications\${APP_EXECUTABLE_FILENAME}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro neoreadReadUninstallerRoot HIVE RESULT
  ReadRegStr $0 ${HIVE} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !ifdef UNINSTALL_REGISTRY_KEY_2
    ${If} $0 == ""
      ReadRegStr $0 ${HIVE} "${UNINSTALL_REGISTRY_KEY_2}" UninstallString
    ${EndIf}
  !endif
  Push $0
  Call GetInQuotes
  Pop $0
  ${If} $0 != ""
    Push $0
    Call GetFileParent
    Pop $0
  ${EndIf}
  Push $0
  Call neoreadCheckInstallation
  Pop "${RESULT}"
!macroend

; This section precedes electron-builder's install section, including silent
; installs. customInstall/customUnInstall run too late to protect old data.
!macro customHeader
!ifndef BUILD_UNINSTALLER
  !include FileFunc.nsh

  Var neoreadNewRoot
  Var neoreadUserRoot
  Var neoreadMachineRoot
  Var neoreadUserUninstallRoot
  Var neoreadMachineUninstallRoot
  Var neoreadUnsafeLibrary
  Var neoreadOtherLibrary

  Function neoreadFoundLibrary
    Exch $0
    GetFullPathName $0 "$0"
    ${If} $neoreadUnsafeLibrary == ""
      StrCpy $neoreadUnsafeLibrary $0
    ${ElseIf} $0 != $neoreadUnsafeLibrary
      StrCpy $neoreadOtherLibrary $0
    ${EndIf}
    Pop $0
  FunctionEnd

  ; Stack argument: directory. Preserve registers across recursive calls.
  Function neoreadScanLibraries
    Exch $0
    Push $1
    Push $2
    Push $3
    Push $4
    IfFileExists "$0\neoread.sqlite" root_library
    IfFileExists "$0\reader.sqlite" root_library
    Goto scan_directory
    root_library:
      Push $0
      Call neoreadFoundLibrary
      ${If} $neoreadOtherLibrary != ""
        Goto scan_return
      ${EndIf}
    scan_directory:
      ClearErrors
      FindFirst $1 $2 "$0\*"
      IfErrors scan_failed scan_next
    scan_failed:
      DetailPrint "library.install_scan_skipped: could not enumerate directory"
      Goto scan_return
    scan_next:
      ${If} $2 == ""
        Goto scan_done
      ${EndIf}
      ${If} $2 != "."
      ${AndIf} $2 != ".."
        StrCpy $4 "$0\$2"
        System::Call 'kernel32::GetFileAttributesW(w r4) i .r3'
        ${If} $3 != -1
          IntOp $4 $3 & 0x10
          ${If} $4 != 0
            ; Check the link root but do not recursively follow links.
            IntOp $4 $3 & 0x400
            ${If} $4 != 0
              IfFileExists "$0\$2\neoread.sqlite" link_library
              IfFileExists "$0\$2\reader.sqlite" link_library
              DetailPrint "library.install_scan_skipped: directory link"
            ${Else}
              Push "$0\$2"
              Call neoreadScanLibraries
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      Goto scan_advance
    link_library:
      Push "$0\$2"
      Call neoreadFoundLibrary
    scan_advance:
      ${If} $neoreadOtherLibrary != ""
        Goto scan_done
      ${EndIf}
      ClearErrors
      FindNext $1 $2
      IfErrors scan_done scan_next
    scan_done:
      FindClose $1
    scan_return:
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
  FunctionEnd

  Function neoreadCheckInstallation
    Exch $0
    Push $1
    ${If} $0 != ""
      GetFullPathName $0 "$0"
      StrCpy $1 $0 1 -1
      ${If} $1 == "\"
        StrLen $1 $0
        ${If} $1 > 3
          StrCpy $0 $0 -1
        ${EndIf}
      ${EndIf}
      ${If} $0 != ""
      ${AndIf} $neoreadOtherLibrary == ""
      ${AndIf} $0 != $neoreadNewRoot
      ${AndIf} $0 != $neoreadUserRoot
      ${AndIf} $0 != $neoreadMachineRoot
      ${AndIf} $0 != $neoreadUserUninstallRoot
      ${AndIf} $0 != $neoreadMachineUninstallRoot
        Push $0
        Call neoreadScanLibraries
      ${EndIf}
    ${EndIf}
    Pop $1
    Exch $0
  FunctionEnd

  Section "-Check NeoRead libraries"
    ; The assisted build's silent per-machine flow elevates in the following
    ; section and reruns this guard. Handle that case only in the inner process.
    !ifdef UAC_SYNCREGISTERS
      !ifndef INSTALL_MODE_PER_ALL_USERS
        !ifndef ONE_CLICK
          ${If} $hasPerMachineInstallation == "1"
          ${AndIf} ${Silent}
          ${AndIfNot} ${UAC_IsAdmin}
            Goto guard_done
          ${EndIf}
        !endif
      !endif
    !endif
    Push $INSTDIR
    Call neoreadCheckInstallation
    Pop $neoreadNewRoot
    ; Old uninstallers may run even when a different new location was selected.
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    Push $0
    Call neoreadCheckInstallation
    Pop $neoreadUserRoot
    ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    Push $0
    Call neoreadCheckInstallation
    Pop $neoreadMachineRoot
    !insertmacro neoreadReadUninstallerRoot HKCU $neoreadUserUninstallRoot
    !insertmacro neoreadReadUninstallerRoot HKLM $neoreadMachineUninstallRoot

    ${If} $neoreadUnsafeLibrary == ""
      Goto guard_done
    ${EndIf}
    MessageBox MB_OK|MB_ICONSTOP "安装目录内有书库，请先用 NeoRead 将书库移至安装目录之外再安装。$\r$\n$neoreadUnsafeLibrary" /SD IDOK
    DetailPrint "library.install_cancelled: stopped before uninstall"
    SetErrorLevel 1
    Quit
    guard_done:
      ClearErrors
  SectionEnd
!endif
!macroend
