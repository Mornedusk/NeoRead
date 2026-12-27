package neoread

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type chatWorkspace struct {
	ID        string `json:"id"`
	Directory string `json:"directory"`
	Name      string `json:"name"`
}

func (s *Server) listChatWorkspaces(w http.ResponseWriter, r *http.Request) {
	rows, err := s.Store.DB.QueryContext(r.Context(), "SELECT id,directory FROM chat_workspace_registry ORDER BY rowid DESC")
	if err != nil {
		fail(w, 500, "无法读取工作目录列表")
		return
	}
	defer rows.Close()
	workspaces := []chatWorkspace{}
	for rows.Next() {
		var workspace chatWorkspace
		if err = rows.Scan(&workspace.ID, &workspace.Directory); err != nil {
			fail(w, 500, "无法读取工作目录列表")
			return
		}
		workspace.Name = filepath.Base(workspace.Directory)
		if filepath.Dir(workspace.Directory) == workspace.Directory {
			workspace.Name = workspace.Directory
		}
		workspaces = append(workspaces, workspace)
	}
	if rows.Err() != nil {
		fail(w, 500, "无法读取工作目录列表")
		return
	}
	respond(w, 200, workspaces)
}

func (s *Server) selectChatWorkspace(ctx context.Context, workspaceID, pickedDirectory *string) (string, int, error) {
	if pickedDirectory != nil {
		if *pickedDirectory == "" {
			return "", 200, nil
		}
		resolved, err := resolveChatWorkDirectory(*pickedDirectory)
		if err != nil {
			return "", 400, err
		}
		return resolved, 200, nil
	}
	var directory string
	err := s.Store.DB.QueryRowContext(ctx, "SELECT directory FROM chat_workspace_registry WHERE id=?", *workspaceID).Scan(&directory)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 404, errors.New("工作目录不存在")
	}
	if err != nil {
		return "", 500, errors.New("无法读取工作目录")
	}
	// A registered directory can disappear or become a link to another folder.
	if err := validateBoundDirectory(directory); err != nil {
		return "", 409, err
	}
	return directory, 200, nil
}

// The desktop bridge uses Electron's own dialog. This route gives the local
// browser client a native dialog from the same host that runs the Agent.
func (s *Server) chooseChatWorkspaceDirectory(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	directory, err := pickSystemWorkspaceDirectory(ctx)
	if err != nil {
		if r.Context().Err() == nil {
			s.diagnosticEvent(slog.LevelWarn, "chat.workspace.picker_failed", "requestId", requestID(r.Context()), "reasonCode", "native_dialog_unavailable")
			fail(w, 503, "无法打开系统文件夹选择器，请在 NeoRead 桌面端添加工作目录")
		}
		return
	}
	respond(w, 200, map[string]string{"directory": directory})
}

func pickSystemWorkspaceDirectory(ctx context.Context) (string, error) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.CommandContext(ctx, "osascript", "-e", `try
			return POSIX path of (choose folder with prompt "选择工作目录")
		on error number -128
			return ""
		end try`)
	case "windows":
		cmd = exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-Command",
			`$ErrorActionPreference = 'Stop'
			[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
			Add-Type -AssemblyName System.Windows.Forms
			$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
			try {
				if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
					[Console]::WriteLine($dialog.SelectedPath)
				}
			} finally { $dialog.Dispose() }`)
	default:
		switch {
		case os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "":
			return "", errors.New("desktop display is unavailable")
		case runtime.GOOS != "linux":
			return "", errors.New("directory picker is unavailable")
		}
		if zenity, err := exec.LookPath("zenity"); err == nil {
			cmd = exec.CommandContext(ctx, zenity, "--file-selection", "--directory", "--title=选择工作目录")
		} else if kdialog, err := exec.LookPath("kdialog"); err == nil {
			cmd = exec.CommandContext(ctx, kdialog, "--getexistingdirectory", "--title", "选择工作目录")
		} else {
			return "", errors.New("directory picker is unavailable")
		}
	}
	output, err := cmd.Output()
	var exit *exec.ExitError
	if runtime.GOOS == "linux" && errors.As(err, &exit) && exit.ExitCode() == 1 && len(exit.Stderr) == 0 {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	directory := strings.TrimRight(string(output), "\r\n")
	if directory == "" {
		return "", nil
	}
	return resolveChatWorkDirectory(directory)
}
