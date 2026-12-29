package main

import (
	"context"
	_ "embed"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/runtime"
	"github.com/innboom/telegram-cloud-drive/client/internal/sysopen"
)

//go:embed icon.png
var appIconPNG []byte

func main() {
	cfgPath := flag.String("config", "", "配置文件路径（默认自动发现同目录或用户配置目录的 config.toml）")
	webDir := flag.String("web-dir", "", "前端静态资源目录（默认自动复用仓库 public/ 或内置资源）")
	minimized := flag.Bool("minimized", false, "启动时最小化到系统托盘")
	cloudOnly := flag.Bool("cloud-only", false, "不连接 Telegram MTProto（仅云端同步模式）")
	flag.Parse()
	initialDeepLink := sysopen.FindDeepLinkArg(flag.Args())
	if initialDeepLink == nil {
		initialDeepLink = sysopen.FindDeepLinkArg(os.Args[1:])
	}

	// Fast-path handoff to an already-running desktop instance via authenticated
	// loopback IPC (reliable on Windows where Wails v3's FindWindowW cannot locate
	// HWND_MESSAGE single-instance windows, and works without ExecJS).
	if cfgPeek, _, err := config.LoadOrDefault(*cfgPath); err == nil && cfgPeek != nil {
		cmd := sysopen.DesktopCommand{Action: "focus"}
		if initialDeepLink != nil {
			cmd = sysopen.DesktopCommand{
				Action: "open",
				ID:     initialDeepLink.ID,
				Folder: initialDeepLink.Folder,
				Origin: initialDeepLink.Origin,
			}
		}
		if ok, _ := sysopen.SendCommandToRunning(cfgPeek.DataDir, cmd); ok {
			return
		}
	}

	appCtx, cancelApp := context.WithCancel(context.Background())
	defer cancelApp()

	var (
		trayMu          sync.Mutex
		tray            *application.SystemTray
		trayMenu        *application.Menu
		webUIItem       *application.MenuItem
		openBrowserItem *application.MenuItem
		webDAVItem      *application.MenuItem
		copyWebDAVItem  *application.MenuItem
		syncItem        *application.MenuItem
		mainWin         *application.WebviewWindow
		quitting        atomic.Bool
	)

	syncTray := func(snap runtime.StateSnapshot) {
		trayMu.Lock()
		defer trayMu.Unlock()
		if trayMenu == nil || snap.Config == nil {
			return
		}
		webUIOn := snap.Config.Server.WebUIEnabled()
		webDAVOn := snap.Config.Server.WebDAVEnabled()
		extAddr := displayAddr(snap.Config.Server.Listen)

		if webUIItem != nil {
			webUIItem.SetChecked(webUIOn)
		}
		if openBrowserItem != nil {
			openBrowserItem.SetEnabled(webUIOn && snap.RuntimeStatus.ExternalListening)
			if webUIOn && snap.RuntimeStatus.ExternalListening {
				openBrowserItem.SetLabel(fmt.Sprintf("在浏览器中打开 Web UI (http://%s)", extAddr))
			} else {
				openBrowserItem.SetLabel("在浏览器中打开 Web UI（已关闭）")
			}
		}
		if webDAVItem != nil {
			webDAVItem.SetChecked(webDAVOn)
		}
		if copyWebDAVItem != nil {
			copyWebDAVItem.SetEnabled(webDAVOn && snap.RuntimeStatus.ExternalListening)
		}
		if syncItem != nil {
			syncItem.SetEnabled(snap.Config.CloudConfigured())
		}
		if tray != nil {
			tip := "Telegram Cloud Drive"
			if snap.RuntimeStatus.MTProtoState == "ready" {
				tip += " · MTProto 已就绪"
			} else if snap.RuntimeStatus.MTProtoState == "connecting" {
				tip += " · MTProto 连接中"
			} else if snap.RuntimeStatus.MTProtoState == "error" {
				tip += " · MTProto 连接异常"
			} else if !snap.Config.CloudConfigured() {
				tip += " · 待配置"
			}
			tray.SetTooltip(tip)
		}
		trayMenu.Update()
	}

	var app *application.App
	mgr, err := runtime.NewManager(runtime.Options{
		ConfigPath: *cfgPath,
		WebDir:     *webDir,
		DesktopApp: true,
		CloudOnly:  *cloudOnly,
		PickFile: func(_ context.Context, title string) (string, error) {
			if app == nil {
				return "", nil
			}
			dlg := app.Dialog.OpenFile().
				SetTitle(title).
				AddFilter("可执行文件 (*.exe)", "*.exe").
				AddFilter("所有文件 (*.*)", "*.*")
			if mainWin != nil {
				dlg.AttachToWindow(mainWin)
			}
			return dlg.PromptForSingleSelection()
		},
		OnStateChange: syncTray,
	})
	if err != nil {
		fatalError(fmt.Sprintf("初始化配置失败：%v", err))
		return
	}

	var showMainWindow func()

	// Create Wails app BEFORE mgr.Start() so SingleInstance acquires the lock
	// immediately and exits without touching SQLite or binding ports if already running.
	app = application.New(application.Options{
		Name:        "Telegram Cloud Drive",
		Description: "Telegram Cloud Drive 本地桌面客户端",
		Icon:        appIconPNG,
		SingleInstance: &application.SingleInstanceOptions{
			UniqueID: "space.ykh.telegram-cloud-drive.desktop",
			OnSecondInstanceLaunch: func(data application.SecondInstanceData) {
				if showMainWindow != nil {
					showMainWindow()
				}
				if dl := sysopen.FindDeepLinkArg(data.Args); dl != nil {
					if ws := mgr.WebServer(); ws != nil {
						ws.DispatchDesktopCommand(sysopen.DesktopCommand{
							Action: "open",
							ID:     dl.ID,
							Folder: dl.Folder,
							Origin: dl.Origin,
						})
					}
				}
			},
		},
		Windows: application.WindowsOptions{
			WndClass:                      "TelegramCloudDriveDesktop",
			DisableQuitOnLastWindowClosed: true,
			WebviewUserDataPath:           filepath.Join(mgr.Config().DataDir, "webview2"),
		},
		OnShutdown: func() {
			sysopen.RemoveIPCFile(mgr.Config().DataDir, os.Getpid())
			cancelApp()
			_ = mgr.Close()
		},
	})

	logCloser := setupLogging(mgr.Config().DataDir)
	defer logCloser.Close()

	if exePath, err := os.Executable(); err == nil && exePath != "" {
		if err := sysopen.RegisterURLProtocol(sysopen.ProtocolScheme, "URL:Telegram Cloud Drive Protocol", exePath); err != nil {
			log.Printf("[desktop] 注册 tcd:// 协议失败: %v", err)
		}
	}

	if err := mgr.Start(appCtx); err != nil {
		log.Printf("[desktop] 启动本地服务失败: %v", err)
		app.Dialog.Error().SetTitle("Telegram Cloud Drive").SetMessage(fmt.Sprintf("启动本地服务失败：%v", err)).Show()
		return
	}

	startHidden := (*minimized || mgr.Config().Desktop.StartMinimized) && initialDeepLink == nil
	entryURL := mgr.DesktopEntryURL()
	if initialDeepLink != nil {
		q := url.Values{}
		q.Set("open", initialDeepLink.ID)
		if initialDeepLink.Folder != "" {
			q.Set("folder", initialDeepLink.Folder)
		}
		if initialDeepLink.Origin != "" {
			q.Set("origin", initialDeepLink.Origin)
		}
		entryURL = mgr.DesktopEntryURLWithNext("/?" + q.Encode())
		log.Printf("[desktop] 收到深链冷启动参数: id=%s folder=%s origin=%s", initialDeepLink.ID, initialDeepLink.Folder, initialDeepLink.Origin)
	}

	mainWin = app.Window.NewWithOptions(application.WebviewWindowOptions{
		Name:                       "main",
		Title:                      "Telegram Cloud Drive",
		Width:                      1240,
		Height:                     820,
		MinWidth:                   900,
		MinHeight:                  600,
		URL:                        entryURL,
		BackgroundColour:           application.NewRGB(255, 255, 255),
		Hidden:                     startHidden,
		DefaultContextMenuDisabled: true,
		KeyBindings: map[string]func(window application.Window){
			"F5":           func(w application.Window) { w.Reload() },
			"ctrl+r":       func(w application.Window) { w.Reload() },
			"ctrl+shift+r": func(w application.Window) { w.ForceReload() },
		},
		Windows: application.WindowsWindow{
			Theme:       application.Light,
			DisableMenu: true,
		},
	})

	showMainWindow = func() {
		if mainWin == nil {
			return
		}
		if mainWin.IsMinimised() {
			mainWin.UnMinimise()
		}
		mainWin.Show()
		application.InvokeSync(func() {
			if hwnd := mainWin.NativeWindow(); hwnd != nil {
				sysopen.BringWindowToFront(uintptr(hwnd))
			}
		})
		mainWin.Focus()
	}
	if ws := mgr.WebServer(); ws != nil {
		ws.SetDesktopFocusHook(showMainWindow)
	}

	mainWin.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		if quitting.Load() {
			return
		}
		if mgr.Config().Desktop.CloseToTrayEnabled() {
			e.Cancel()
			mainWin.Hide()
			return
		}
		quitting.Store(true)
		go app.Quit()
	})

	// Publish IPC endpoint only AFTER window and focus hooks are fully registered.
	if err := sysopen.WriteIPCFile(mgr.Config().DataDir, sysopen.IPCInfo{
		PID:    os.Getpid(),
		Origin: mgr.InternalOrigin(),
		Token:  mgr.InternalToken(),
	}); err != nil {
		log.Printf("[desktop] 写入进程通信文件失败: %v", err)
	}

	// Build native system tray & menu
	tray = app.SystemTray.New()
	tray.SetIcon(appIconPNG)
	tray.SetTooltip("Telegram Cloud Drive")
	tray.OnClick(showMainWindow)
	tray.OnDoubleClick(showMainWindow)

	trayMenu = app.NewMenu()
	trayMenu.Add("打开主窗口").OnClick(func(_ *application.Context) {
		showMainWindow()
	})
	trayMenu.Add("打开客户端设置").OnClick(func(_ *application.Context) {
		showMainWindow()
		if ws := mgr.WebServer(); ws != nil {
			ws.DispatchDesktopCommand(sysopen.DesktopCommand{Action: "settings"})
		}
	})
	trayMenu.Add("重新加载界面").OnClick(func(_ *application.Context) {
		showMainWindow()
		mainWin.ForceReload()
	})
	trayMenu.AddSeparator()

	syncItem = trayMenu.Add("立即增量同步")
	syncItem.OnClick(func(_ *application.Context) {
		go func() {
			ctx, cancel := context.WithTimeout(appCtx, 60*time.Second)
			defer cancel()
			res, err := mgr.TriggerSync(ctx, false)
			if err != nil {
				log.Printf("[tray] 手动同步失败: %v", err)
				return
			}
			log.Printf("[tray] 手动同步完成: applied=%d seq=%d", res.AppliedRows, res.LastSeq)
			if mainWin != nil && mainWin.IsVisible() {
				if ws := mgr.WebServer(); ws != nil {
					ws.DispatchDesktopCommand(sysopen.DesktopCommand{Action: "sync"})
				}
			}
		}()
	})
	trayMenu.AddSeparator()

	cfgInit := mgr.Config()
	webUIItem = trayMenu.AddCheckbox("启用外部浏览器 Web UI", cfgInit.Server.WebUIEnabled())
	webUIItem.OnClick(func(_ *application.Context) {
		go func() {
			next := !mgr.Config().Server.WebUIEnabled()
			ctx, cancel := context.WithTimeout(appCtx, 10*time.Second)
			defer cancel()
			if err := mgr.SetWebUIEnabled(ctx, next); err != nil {
				log.Printf("[tray] 切换外部 Web UI 失败: %v", err)
			}
			syncTray(mgr.Snapshot())
		}()
	})

	openBrowserItem = trayMenu.Add("在浏览器中打开 Web UI")
	openBrowserItem.OnClick(func(_ *application.Context) {
		snap := mgr.Snapshot()
		if !snap.Config.Server.WebUIEnabled() || !snap.RuntimeStatus.ExternalListening {
			return
		}
		_ = app.Browser.OpenURL("http://" + displayAddr(snap.Config.Server.Listen) + "/")
	})

	webDAVItem = trayMenu.AddCheckbox("启用本地 WebDAV 与流媒体", cfgInit.Server.WebDAVEnabled())
	webDAVItem.OnClick(func(_ *application.Context) {
		go func() {
			next := !mgr.Config().Server.WebDAVEnabled()
			ctx, cancel := context.WithTimeout(appCtx, 10*time.Second)
			defer cancel()
			if err := mgr.SetWebDAVEnabled(ctx, next); err != nil {
				log.Printf("[tray] 切换本地 WebDAV 失败: %v", err)
			}
			syncTray(mgr.Snapshot())
		}()
	})

	copyWebDAVItem = trayMenu.Add("复制本地 WebDAV 地址")
	copyWebDAVItem.OnClick(func(_ *application.Context) {
		snap := mgr.Snapshot()
		app.Clipboard.SetText("http://" + displayAddr(snap.Config.Server.Listen) + "/dav/")
	})

	trayMenu.AddSeparator()
	trayMenu.Add("退出").OnClick(func(_ *application.Context) {
		quitting.Store(true)
		app.Quit()
	})

	tray.SetMenu(trayMenu)
	syncTray(mgr.Snapshot())

	if err := app.Run(); err != nil {
		log.Printf("[desktop] 应用运行退出: %v", err)
	}
}

func displayAddr(listen string) string {
	host, port, err := net.SplitHostPort(strings.TrimSpace(listen))
	if err != nil {
		return listen
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		return net.JoinHostPort("127.0.0.1", port)
	}
	return listen
}

const maxDesktopLogBytes = 5 * 1024 * 1024

type rotatingLogFile struct {
	mu      sync.Mutex
	path    string
	maxSize int64
	file    *os.File
	size    int64
}

func newRotatingLogFile(logPath string, maxSize int64) (*rotatingLogFile, error) {
	r := &rotatingLogFile{path: logPath, maxSize: maxSize}
	if info, err := os.Stat(logPath); err == nil && info.Size() >= maxSize {
		_ = os.Remove(logPath + ".1")
		_ = os.Rename(logPath, logPath+".1")
	}
	if err := r.openLocked(); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *rotatingLogFile) openLocked() error {
	f, err := os.OpenFile(r.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	var sz int64
	if info, serr := f.Stat(); serr == nil {
		sz = info.Size()
	}
	r.file = f
	r.size = sz
	return nil
}

func (r *rotatingLogFile) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file == nil {
		return 0, os.ErrClosed
	}
	if r.maxSize > 0 && r.size+int64(len(p)) > r.maxSize {
		_ = r.file.Close()
		r.file = nil
		_ = os.Remove(r.path + ".1")
		_ = os.Rename(r.path, r.path+".1")
		if err := r.openLocked(); err != nil {
			return 0, err
		}
	}
	n, err := r.file.Write(p)
	r.size += int64(n)
	return n, err
}

func (r *rotatingLogFile) Close() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.file == nil {
		return nil
	}
	err := r.file.Close()
	r.file = nil
	return err
}

func setupLogging(dataDir string) io.Closer {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nopCloser{}
	}
	logPath := filepath.Join(dataDir, "desktop.log")
	rf, err := newRotatingLogFile(logPath, maxDesktopLogBytes)
	if err != nil {
		return nopCloser{}
	}
	log.SetOutput(bestEffortMultiWriter{file: rf, stderr: os.Stderr})
	log.SetFlags(log.LstdFlags)
	log.Printf("[desktop] Telegram Cloud Drive 桌面客户端启动")
	return rf
}

// bestEffortMultiWriter always writes to the log file even when stderr is
// invalid under -H=windowsgui (where io.MultiWriter would abort early).
type bestEffortMultiWriter struct {
	file   io.Writer
	stderr io.Writer
}

func (w bestEffortMultiWriter) Write(p []byte) (int, error) {
	if w.stderr != nil {
		_, _ = w.stderr.Write(p)
	}
	return w.file.Write(p)
}

func fatalError(msg string) {
	log.Printf("[desktop] FATAL: %s", msg)
	app := application.New(application.Options{Name: "Telegram Cloud Drive"})
	app.Dialog.Error().SetTitle("Telegram Cloud Drive").SetMessage(msg).Show()
}

type nopCloser struct{}

func (nopCloser) Close() error { return nil }
