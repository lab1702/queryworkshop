# What the Windows installer and uninstaller do about a Query Workshop that is open.
#
# electron-builder's own way is to end it, and tables in memory, open transactions and running
# queries go with it, without the question Query Workshop asks before it closes. Here nothing is
# ever ended: the user is asked to close it, and with /S, where nobody is asked, the installer or
# uninstaller stops with exit code 2 before it has changed anything.
#
# electron-builder includes this file in the installer and the uninstaller, which it compiles one
# after the other: BUILD_UNINSTALLER is defined for the second. A function an uninstaller calls
# must have a name that starts with "un.".

!include "LogicLib.nsh"

!ifdef BUILD_UNINSTALLER
  !define QW_UN "un."
!else
  !define QW_UN ""
!endif

# How often it is looked again before Query Workshop is said to be open, and the milliseconds
# between: its engine's process may take a moment longer to go than its window.
!define QW_LOOKS 5
!define QW_LOOK_PAUSE 400

# Tells whether the Query Workshop in a folder is running, its engine's process included, which has
# the same executable. Push the folder; pop 1 if it is running, 0 if not. Changes $0 to $7.
#
# Windows lets nobody write to the executable of a running program, whoever runs it, so it is
# opened for writing (nothing is written), and that is the answer. Only where this user may not
# write there anyway, as with an installation for all users before the administrator's rights are
# asked for, the processes are gone through instead. No PowerShell is needed, which may be blocked.
!macro qwFunctions
  Function ${QW_UN}qwRunningIn
    Pop $0
    StrCpy $7 0
    System::Call 'kernel32::CreateFileW(w "$0\${APP_EXECUTABLE_FILENAME}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) i.r1 ?e'
    Pop $2
    ${If} $1 != -1
      System::Call 'kernel32::CloseHandle(i r1)'
    ${ElseIf} $2 == 32 # ERROR_SHARING_VIOLATION
      StrCpy $7 1
    ${ElseIf} $2 != 2 # ERROR_FILE_NOT_FOUND
    ${AndIf} $2 != 3 # ERROR_PATH_NOT_FOUND
      Push $0
      Call ${QW_UN}qwListedIn
      Pop $7
    ${EndIf}
    Push $7
  FunctionEnd

  # The same, from the list of processes. One whose folder this user may not see counts as running
  # there: it is better to ask once too often. The uninstaller is in the folder as well, but has
  # another name. Changes $0 to $7.
  Function ${QW_UN}qwListedIn
    Pop $0
    StrCpy $7 0
    StrLen $6 "$0\"
    System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) i.r1'
    ${If} $1 != -1
      System::Alloc 556 # PROCESSENTRY32W, as a 32-bit program such as this has it
      Pop $2
      System::Call '*$2(i 556)'
      System::Call 'kernel32::Process32FirstW(i r1, p r2) i.r3'
      ${DoWhile} $3 != 0
        System::Call '*$2(i, i, i.r4, i, i, i, i, i, i, &w260.r5)'
        ${If} $5 == "${APP_EXECUTABLE_FILENAME}"
          StrCpy $5 ""
          System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r4) i.r4' # PROCESS_QUERY_LIMITED_INFORMATION
          ${If} $4 != 0
            System::Call 'kernel32::QueryFullProcessImageNameW(i r4, i 0, w .r5, *i ${NSIS_MAX_STRLEN})'
            System::Call 'kernel32::CloseHandle(i r4)'
          ${EndIf}
          StrCpy $4 $5 $6
          ${If} $5 == ""
          ${OrIf} $4 == "$0\"
            StrCpy $7 1
            ${Break}
          ${EndIf}
        ${EndIf}
        System::Call 'kernel32::Process32NextW(i r1, p r2) i.r3'
      ${Loop}
      System::Free $2
      System::Call 'kernel32::CloseHandle(i r1)'
    ${EndIf}
    Push $7
  FunctionEnd

  # Pushes 1 if a Query Workshop that is about to be replaced or removed is running, and 0 if not.
  Function ${QW_UN}qwRunning
    Push $INSTDIR
    Call ${QW_UN}qwRunningIn
    !ifndef BUILD_UNINSTALLER
      # The installer first removes the version there is, which may be in another folder than the
      # one chosen now. Installing for all users removes the user's own as well.
      Pop $7
      ${If} $7 == 0
        ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
        ${If} $0 != ""
          Push $0
          Call qwRunningIn
          Pop $7
        ${EndIf}
      ${EndIf}
      ${If} $7 == 0
      ${AndIf} $installMode == "all"
        ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
        ${If} $0 != ""
          Push $0
          Call qwRunningIn
          Pop $7
        ${EndIf}
      ${EndIf}
      Push $7
    !endif
  FunctionEnd

  # Goes on only once Query Workshop is not running.
  Function ${QW_UN}qwWaitUntilClosed
    ${Do}
      StrCpy $8 0
      ${Do}
        Call ${QW_UN}qwRunning
        Pop $7
        ${If} $7 == 0
          Return
        ${EndIf}
        IntOp $8 $8 + 1
        ${If} $8 >= ${QW_LOOKS}
          ${Break}
        ${EndIf}
        Sleep ${QW_LOOK_PAUSE}
      ${Loop}
      StrCpy $9 "Query Workshop is open. Close it first, so that it can ask about work that is not saved yet, and then choose Retry."
      ${If} $installMode == "all"
        StrCpy $9 "$9$\r$\n$\r$\nIf you do not see it, another user of this computer may have it open."
      ${EndIf}
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$9" /SD IDCANCEL IDCANCEL`
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${Loop}
  FunctionEnd
!macroend

!macro customHeader
  !insertmacro qwFunctions
  !ifndef BUILD_UNINSTALLER
    # Runs before electron-builder's own section. That one does not check when it was started again
    # with an administrator's rights, and with /S asks for those rights before it checks, after
    # which it ends with exit code 0 whatever became of the installation.
    Section "-closeFirst"
      Call qwWaitUntilClosed
    SectionEnd
  !endif
!macroend

# Takes the place of electron-builder's check, which ends the app.
!macro customCheckAppRunning
  Call ${QW_UN}qwWaitUntilClosed
!macroend
