import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser

# Reconfigurare iesire consola pentru compatibilitate Windows cp1252 / UTF-8
# (sub pythonw.exe, sys.stdout / sys.stderr sunt None si trebuie redirectionate pentru uvicorn)
if sys.stdout is None:
    try:
        sys.stdout = open(os.devnull, "w", encoding="utf-8", errors="replace")
    except Exception:
        pass
elif hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if sys.stderr is None:
    try:
        sys.stderr = open(os.devnull, "w", encoding="utf-8", errors="replace")
    except Exception:
        pass
elif hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HOST = "127.0.0.1"


def find_available_port(start_port: int = 8000, max_attempts: int = 50) -> int:
    """Gaseste primul port disponibil incepand cu start_port."""
    for p in range(start_port, start_port + max_attempts):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind((HOST, p))
                return p
            except OSError:
                continue
    return start_port


def wait_for_server(host: str, port: int, timeout: float = 6.0) -> bool:
    """Asteapta pana cand serverul FastAPI raspunde la conexiuni TCP."""
    start = time.time()
    while time.time() - start < timeout:
        try:
            with socket.create_connection((host, port), timeout=0.2):
                return True
        except OSError:
            time.sleep(0.1)
    return False


def run_server(port: int):
    import uvicorn
    from app.backend.server import app
    uvicorn.run(app, host=HOST, port=port, log_level="warning")


class GeminiPanelManager:
    """
    Manager pentru meniul/fereastra internă Gemini integrată direct în spațiul hărții.
    - Fereastră mai compactă, poziționată astfel încât să nu se suprapună jos cu meniul/sertarul de jos.
    - Se poate mișca liber (drag de bara de sus) și redimensiona din margini și colțuri în interiorul hărții.
    - Fără titlu sau text pe bara de sus, având doar butonul discret de închidere ✕.
    - Bara de sus preia tema aplicației (Dark / Light).
    - La fiecare deschidere pentru un nou text, navighează pe un chat nou în Gemini.
    - Păstrează permanent cookie-urile și contul Google salvate în data/gemini_profile.
    """
    def __init__(self, get_win):
        self._get_win = get_win
        self._panel = None
        self._webview = None
        self._form = None
        self._header = None
        self._sep = None
        self._btn_close = None
        self._btn_close_normal_fore = "#94a3b8"
        self._edges = []
        self._current_theme = "dark"
        self._initialized = False
        self._user_positioned = False
        self._action_state = {
            "action": None,
            "start_x": 0, "start_y": 0,
            "orig_left": 0, "orig_top": 0,
            "orig_w": 0, "orig_h": 0,
        }

    def _detect_theme(self) -> str:
        try:
            from app.backend.setari import load_settings
            return load_settings().get("theme", "dark")
        except Exception:
            pass
        return "dark"

    def apply_theme(self, theme: str):
        self._current_theme = theme or "dark"
        if not self._header or not self._panel:
            return
        try:
            import System.Drawing as Drawing
            is_dark = (self._current_theme == "dark")
            if is_dark:
                bg_header = "#212121"
                border_col = "#383838"
                sep_col = "#2f2f2f"
                close_col = "#b4b4b4"
            else:
                bg_header = "#ffffff"
                border_col = "#cbd5e1"
                sep_col = "#e2e8f0"
                close_col = "#64748b"

            self._panel.BackColor = Drawing.ColorTranslator.FromHtml(border_col)
            self._header.BackColor = Drawing.ColorTranslator.FromHtml(bg_header)
            if self._sep:
                self._sep.BackColor = Drawing.ColorTranslator.FromHtml(sep_col)
            if self._btn_close:
                self._btn_close_normal_fore = close_col
                self._btn_close.ForeColor = Drawing.ColorTranslator.FromHtml(close_col)
            for edge in self._edges:
                edge.BackColor = Drawing.ColorTranslator.FromHtml(border_col)
        except Exception as e:
            print(f"[WARN] apply_theme error: {e}")

    def _update_initial_bounds(self):
        if not self._panel or not self._form or self._form.IsDisposed:
            return
        try:
            scale = getattr(self._form, "_scale", 1.0)
            top_offset = int(62 * scale)       # Sub bara topbar (56px)
            bottom_offset = int(88 * scale)    # Deasupra sertarului și controalelor de jos ca să nu se suprapună
            side_offset = int(48 * scale)

            avail_w = max(400, self._form.ClientSize.Width - 2 * side_offset)
            avail_h = max(300, self._form.ClientSize.Height - top_offset - bottom_offset)

            # Dimensiuni mai compacte pentru a lăsa spațiu generos în jur
            panel_w = min(int(840 * scale), avail_w)
            panel_h = min(int(580 * scale), avail_h)

            panel_left = (self._form.ClientSize.Width - panel_w) // 2
            panel_top = top_offset + max(0, (avail_h - panel_h) // 2)

            self._panel.Width = panel_w
            self._panel.Height = panel_h
            self._panel.Left = panel_left
            self._panel.Top = panel_top
        except Exception as e:
            print(f"[WARN] _update_initial_bounds error: {e}")

    def _ensure_init(self) -> bool:
        if self._initialized and self._panel is not None:
            return True
        w = self._get_win()
        if not w:
            return False
        form = getattr(w, "native", None)
        if not form:
            return False

        try:
            import clr
            import webview
            wv_dir = os.path.dirname(webview.__file__)
            dll_path = os.path.join(wv_dir, "lib", "Microsoft.Web.WebView2.WinForms.dll")
            if os.path.exists(dll_path):
                clr.AddReference(dll_path)
            else:
                clr.AddReference("Microsoft.Web.WebView2.WinForms")

            from Microsoft.Web.WebView2.WinForms import WebView2, CoreWebView2CreationProperties
            import System
            import System.Windows.Forms as WinForms
            import System.Drawing as Drawing

            scale = getattr(form, "_scale", 1.0)
            panel = WinForms.Panel()
            panel.Anchor = getattr(WinForms.AnchorStyles, "None")
            panel.Visible = False

            # Bara de sus - compactă (28px), fără titlu sau text, servește ca zonă de drag
            header = WinForms.Panel()
            header.Height = int(28 * scale)
            header.Dock = WinForms.DockStyle.Top
            header.Cursor = WinForms.Cursors.SizeAll

            btn_close = WinForms.Button()
            btn_close.Text = "✕"
            btn_close.Dock = WinForms.DockStyle.Right
            btn_close.Width = int(28 * scale)
            btn_close.FlatStyle = WinForms.FlatStyle.Flat
            btn_close.FlatAppearance.BorderSize = 0
            btn_close.BackColor = Drawing.Color.Transparent
            btn_close.Cursor = WinForms.Cursors.Hand
            btn_close.Font = Drawing.Font("Segoe UI", 10, Drawing.FontStyle.Bold)

            def on_enter(s, e):
                btn_close.BackColor = Drawing.ColorTranslator.FromHtml("#ef4444")
                btn_close.ForeColor = Drawing.Color.White

            def on_leave(s, e):
                btn_close.BackColor = Drawing.Color.Transparent
                btn_close.ForeColor = Drawing.ColorTranslator.FromHtml(self._btn_close_normal_fore)

            btn_close.MouseEnter += on_enter
            btn_close.MouseLeave += on_leave
            btn_close.Click += lambda s, e: self.close()
            header.Controls.Add(btn_close)

            sep = WinForms.Panel()
            sep.Height = 1
            sep.Dock = WinForms.DockStyle.Bottom
            header.Controls.Add(sep)

            # Margini și colțuri pentru redimensionare
            edge_w = int(6 * scale)
            edge_bottom = WinForms.Panel()
            edge_bottom.Height = edge_w
            edge_bottom.Dock = WinForms.DockStyle.Bottom
            edge_bottom.Cursor = WinForms.Cursors.SizeNS

            grip_size = int(18 * scale)
            grip_br = WinForms.Panel()
            grip_br.Width = grip_size
            grip_br.Dock = WinForms.DockStyle.Right
            grip_br.Cursor = WinForms.Cursors.SizeNWSE
            edge_bottom.Controls.Add(grip_br)

            grip_bl = WinForms.Panel()
            grip_bl.Width = grip_size
            grip_bl.Dock = WinForms.DockStyle.Left
            grip_bl.Cursor = WinForms.Cursors.SizeNESW
            edge_bottom.Controls.Add(grip_bl)

            edge_left = WinForms.Panel()
            edge_left.Width = edge_w
            edge_left.Dock = WinForms.DockStyle.Left
            edge_left.Cursor = WinForms.Cursors.SizeWE

            edge_right = WinForms.Panel()
            edge_right.Width = edge_w
            edge_right.Dock = WinForms.DockStyle.Right
            edge_right.Cursor = WinForms.Cursors.SizeWE

            self._edges = [edge_bottom, edge_left, edge_right, grip_br, grip_bl]

            # Handlere pentru drag (mutare) și redimensionare
            def start_act(action, s, e):
                if e.Button == WinForms.MouseButtons.Left:
                    pos = WinForms.Cursor.Position
                    self._action_state["action"] = action
                    self._action_state["start_x"] = pos.X
                    self._action_state["start_y"] = pos.Y
                    self._action_state["orig_left"] = panel.Left
                    self._action_state["orig_top"] = panel.Top
                    self._action_state["orig_w"] = panel.Width
                    self._action_state["orig_h"] = panel.Height
                    self._user_positioned = True

            def do_act(s, e):
                act = self._action_state.get("action")
                if not act or not self._panel or not self._form or self._form.IsDisposed:
                    return
                sc = getattr(self._form, "_scale", 1.0)
                top_limit = int(62 * sc)
                bottom_limit = self._form.ClientSize.Height - int(85 * sc)
                min_w = int(380 * sc)
                min_h = int(260 * sc)

                pos = WinForms.Cursor.Position
                dx = pos.X - self._action_state["start_x"]
                dy = pos.Y - self._action_state["start_y"]

                if act == "move":
                    new_l = self._action_state["orig_left"] + dx
                    new_t = self._action_state["orig_top"] + dy
                    max_l = max(0, self._form.ClientSize.Width - self._panel.Width)
                    max_t = max(top_limit, bottom_limit - self._panel.Height)
                    self._panel.Left = max(0, min(new_l, max_l))
                    self._panel.Top = max(top_limit, min(new_t, max_t))
                elif act == "right":
                    max_w = self._form.ClientSize.Width - self._panel.Left
                    self._panel.Width = max(min_w, min(self._action_state["orig_w"] + dx, max_w))
                elif act == "left":
                    new_w = self._action_state["orig_w"] - dx
                    new_l = self._action_state["orig_left"] + dx
                    if new_w >= min_w and new_l >= 0:
                        self._panel.Width = new_w
                        self._panel.Left = new_l
                elif act == "bottom":
                    max_h = bottom_limit - self._panel.Top
                    self._panel.Height = max(min_h, min(self._action_state["orig_h"] + dy, max_h))
                elif act == "bottom-right":
                    max_w = self._form.ClientSize.Width - self._panel.Left
                    max_h = bottom_limit - self._panel.Top
                    self._panel.Width = max(min_w, min(self._action_state["orig_w"] + dx, max_w))
                    self._panel.Height = max(min_h, min(self._action_state["orig_h"] + dy, max_h))
                elif act == "bottom-left":
                    new_w = self._action_state["orig_w"] - dx
                    new_l = self._action_state["orig_left"] + dx
                    max_h = bottom_limit - self._panel.Top
                    if new_w >= min_w and new_l >= 0:
                        self._panel.Width = new_w
                        self._panel.Left = new_l
                    self._panel.Height = max(min_h, min(self._action_state["orig_h"] + dy, max_h))

            def stop_act(s, e):
                self._action_state["action"] = None

            header.MouseDown += lambda s, e: start_act("move", s, e)
            header.MouseMove += do_act
            header.MouseUp += stop_act

            edge_right.MouseDown += lambda s, e: start_act("right", s, e)
            edge_right.MouseMove += do_act
            edge_right.MouseUp += stop_act

            edge_left.MouseDown += lambda s, e: start_act("left", s, e)
            edge_left.MouseMove += do_act
            edge_left.MouseUp += stop_act

            edge_bottom.MouseDown += lambda s, e: start_act("bottom", s, e)
            edge_bottom.MouseMove += do_act
            edge_bottom.MouseUp += stop_act

            grip_br.MouseDown += lambda s, e: start_act("bottom-right", s, e)
            grip_br.MouseMove += do_act
            grip_br.MouseUp += stop_act

            grip_bl.MouseDown += lambda s, e: start_act("bottom-left", s, e)
            grip_bl.MouseMove += do_act
            grip_bl.MouseUp += stop_act

            wv = WebView2()
            props = CoreWebView2CreationProperties()
            try:
                from app.backend.setari import get_app_data_dir
                profile_dir = str(get_app_data_dir() / "gemini_profile")
            except Exception:
                profile_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "data", "gemini_profile"))
            os.makedirs(profile_dir, exist_ok=True)
            props.UserDataFolder = profile_dir
            wv.CreationProperties = props
            wv.Dock = WinForms.DockStyle.Fill
            wv.Source = System.Uri("https://gemini.google.com/app")

            panel.Controls.Add(wv)
            panel.Controls.Add(edge_left)
            panel.Controls.Add(edge_right)
            panel.Controls.Add(edge_bottom)
            panel.Controls.Add(header)
            form.Controls.Add(panel)

            def on_form_resize(s, e):
                if self._panel and self._form and not self._form.IsDisposed:
                    if not self._user_positioned:
                        self._update_initial_bounds()
                    else:
                        # Păstrăm poziția utilizatorului dar ne asigurăm că nu iese din spațiul hărții
                        sc = getattr(self._form, "_scale", 1.0)
                        top_limit = int(62 * sc)
                        bottom_limit = self._form.ClientSize.Height - int(85 * sc)
                        max_l = max(0, self._form.ClientSize.Width - self._panel.Width)
                        max_t = max(top_limit, bottom_limit - self._panel.Height)
                        self._panel.Left = max(0, min(self._panel.Left, max_l))
                        self._panel.Top = max(top_limit, min(self._panel.Top, max_t))

            form.Resize += on_form_resize

            self._form = form
            self._panel = panel
            self._header = header
            self._sep = sep
            self._btn_close = btn_close
            self._webview = wv
            self._initialized = True

            self._update_initial_bounds()
            self.apply_theme(self._detect_theme())
            return True
        except Exception as e:
            print(f"[WARN] GeminiPanelManager init error: {e}")
            return False

    def open(self, theme: str = None) -> bool:
        w = self._get_win()
        if not w:
            return False
        form = getattr(w, "native", None)
        if not form:
            return False

        import System

        def _show():
            if not self._ensure_init():
                return
            if self._panel and not self._panel.IsDisposed:
                if not self._user_positioned:
                    self._update_initial_bounds()
                self.apply_theme(theme or self._detect_theme())
                self._panel.Visible = True
                self._panel.BringToFront()
                try:
                    if self._webview.CoreWebView2 is not None:
                        self._webview.CoreWebView2.Navigate("https://gemini.google.com/app")
                    else:
                        self._webview.Source = System.Uri("https://gemini.google.com/app")
                except Exception:
                    self._webview.Source = System.Uri("https://gemini.google.com/app")

                if self._webview:
                    self._webview.Focus()

        try:
            if form.InvokeRequired:
                form.Invoke(System.Action(_show))
            else:
                _show()
            self.trigger_paste_and_enter(0.75)
            return True
        except Exception as e:
            print(f"[WARN] GeminiPanelManager open error: {e}")
            return False

    def focus_webview(self):
        if not self._webview or not self._form:
            return
        try:
            import System
            def _f():
                try:
                    if self._webview and not self._webview.IsDisposed:
                        self._webview.Focus()
                except Exception:
                    pass
            if self._form.InvokeRequired:
                self._form.Invoke(System.Action(_f))
            else:
                _f()
        except Exception:
            pass

    def trigger_paste_and_enter(self, delay: float = 0.75):
        """
        După 0.75 secunde de la deschiderea/activarea Gemini,
        asigură focusul pe WebView2 și simulează automat apăsarea Ctrl+V urmată de Enter
        pentru expedierea promptului copiat în clipboard.
        """
        import threading, time, ctypes

        def _worker():
            time.sleep(delay)
            self.focus_webview()
            time.sleep(0.04)
            try:
                user32 = ctypes.windll.user32
                VK_CONTROL = 0x11
                VK_V = 0x56
                VK_RETURN = 0x0D
                KEYEVENTF_KEYUP = 0x0002

                # 1. Apasare si eliberare Ctrl + V
                user32.keybd_event(VK_CONTROL, 0, 0, 0)
                time.sleep(0.04)
                user32.keybd_event(VK_V, 0, 0, 0)
                time.sleep(0.05)
                user32.keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0)
                time.sleep(0.04)
                user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)

                # 2. Scurt interval pentru introducerea textului in campul de chat
                time.sleep(0.12)

                # 3. Apasare si eliberare Enter
                user32.keybd_event(VK_RETURN, 0, 0, 0)
                time.sleep(0.05)
                user32.keybd_event(VK_RETURN, 0, KEYEVENTF_KEYUP, 0)
            except Exception as e:
                print(f"[WARN] trigger_paste_and_enter error: {e}")

        threading.Thread(target=_worker, daemon=True).start()

    def close(self) -> bool:
        if not self._panel or not self._form:
            return False
        import System

        def _hide():
            if self._panel and not self._panel.IsDisposed:
                self._panel.Visible = False

        try:
            if self._form.InvokeRequired:
                self._form.Invoke(System.Action(_hide))
            else:
                _hide()
            return True
        except Exception as e:
            print(f"[WARN] GeminiPanelManager close error: {e}")
            return False

    def set_theme(self, theme: str):
        if not self._form or not self._panel:
            return
        import System
        try:
            if self._form.InvokeRequired:
                self._form.Invoke(System.Action(lambda: self.apply_theme(theme)))
            else:
                self.apply_theme(theme)
        except Exception as e:
            print(f"[WARN] GeminiPanelManager set_theme error: {e}")


class WindowAPI:
    def __init__(self, get_win, gemini_mgr=None):
        self._get_win = get_win
        self._is_max = False
        self._gemini_mgr = gemini_mgr

    def open_gemini_panel(self, theme: str = None) -> bool:
        if self._gemini_mgr:
            return self._gemini_mgr.open(theme=theme)
        return False

    def close_gemini_panel(self) -> bool:
        if self._gemini_mgr:
            return self._gemini_mgr.close()
        return False

    def set_gemini_theme(self, theme: str) -> bool:
        if self._gemini_mgr:
            self._gemini_mgr.set_theme(theme)
            return True
        return False

    def minimize(self):
        w = self._get_win()
        if w:
            w.minimize()

    def maximize(self):
        w = self._get_win()
        if w:
            if self._is_max:
                w.restore()
                self._is_max = False
            else:
                w.maximize()
                self._is_max = True

    def close(self):
        w = self._get_win()
        if w:
            w.destroy()

    def drag(self, dx: int, dy: int):
        hwnd = self._get_hwnd()
        if hwnd and sys.platform == 'win32':
            try:
                import ctypes
                user32 = ctypes.windll.user32
                class RECT(ctypes.Structure):
                    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
                rect = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))
                user32.SetWindowPos(
                    hwnd, 0,
                    rect.left + int(dx), rect.top + int(dy),
                    0, 0,
                    0x0001 | 0x0004 | 0x0010 | 0x0040  # SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
                )
                w = self._get_win()
                if w:
                    w.x = rect.left + int(dx)
                    w.y = rect.top + int(dy)
                return
            except Exception as e:
                print(f"[WARN] native drag error: {e}")
        w = self._get_win()
        if w:
            try:
                w.move(w.x + dx, w.y + dy)
            except Exception:
                pass

    def _get_hwnd(self):
        w = self._get_win()
        if not w:
            return None
        native = getattr(w, "native", None)
        if native and hasattr(native, "Handle"):
            try:
                return int(native.Handle.ToInt64())
            except Exception:
                pass
        try:
            from webview.platforms import winforms
            for form in winforms.BrowserView.instances.values():
                return int(form.Handle.ToInt64())
        except Exception:
            pass
        return None

    def start_drag(self) -> bool:
        if self._is_max or sys.platform != 'win32':
            return False
        hwnd = self._get_hwnd()
        if not hwnd:
            return False
        try:
            import ctypes
            user32 = ctypes.windll.user32
            user32.ReleaseCapture()
            user32.SendMessageW(hwnd, 0x00A1, 2, 0)  # WM_NCLBUTTONDOWN, HTCAPTION
            return True
        except Exception as e:
            print(f"[WARN] start_drag: {e}")
            return False

    def start_native_resize(self, direction: str) -> bool:
        if self._is_max or sys.platform != 'win32':
            return False
        hwnd = self._get_hwnd()
        if not hwnd:
            return False
        codes = {
            "left": 10,
            "right": 11,
            "top": 12,
            "top-left": 13,
            "top-right": 14,
            "bottom": 15,
            "bottom-left": 16,
            "bottom-right": 17,
        }
        code = codes.get(direction)
        if not code:
            return False
        try:
            import ctypes
            user32 = ctypes.windll.user32
            user32.ReleaseCapture()
            user32.SendMessageW(hwnd, 0x00A1, code, 0)
            return True
        except Exception as e:
            print(f"[WARN] start_native_resize: {e}")
            return False

    def resize_delta(self, dx: int, dy: int, direction: str):
        if self._is_max:
            return
        hwnd = self._get_hwnd()
        if hwnd and sys.platform == 'win32':
            try:
                import ctypes
                user32 = ctypes.windll.user32
                class RECT(ctypes.Structure):
                    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]
                rect = RECT()
                user32.GetWindowRect(hwnd, ctypes.byref(rect))

                cur_x = int(rect.left)
                cur_y = int(rect.top)
                cur_w = int(rect.right - rect.left)
                cur_h = int(rect.bottom - rect.top)

                w = self._get_win()
                native = getattr(w, "native", None) if w else None
                scale = getattr(native, "_scale", 1.25) if native else 1.25
                if not scale or scale <= 0:
                    scale = 1.0

                if native and hasattr(native, "MinimumSize") and native.MinimumSize.Width > 0:
                    min_w = int(native.MinimumSize.Width)
                    min_h = int(native.MinimumSize.Height)
                else:
                    min_w = int(940 * scale)
                    min_h = int(600 * scale)

                new_x, new_y = cur_x, cur_y
                new_w, new_h = cur_w, cur_h

                idx = int(dx)
                idy = int(dy)

                if 'right' in direction:
                    new_w = max(min_w, cur_w + idx)
                elif 'left' in direction:
                    right_anchor = cur_x + cur_w
                    # Blocare absolută: dacă e la minim și trage spre interior (dx > 0), nu mișcăm nimic
                    if cur_w <= min_w and idx >= 0:
                        return
                    new_w = max(min_w, cur_w - idx)
                    new_x = right_anchor - new_w

                if 'bottom' in direction:
                    new_h = max(min_h, cur_h + idy)
                elif 'top' in direction:
                    bottom_anchor = cur_y + cur_h
                    # Blocare absolută: dacă e la minim și trage spre interior (dy > 0), nu mișcăm nimic
                    if cur_h <= min_h and idy >= 0:
                        return
                    new_h = max(min_h, cur_h - idy)
                    new_y = bottom_anchor - new_h

                if new_x == cur_x and new_y == cur_y and new_w == cur_w and new_h == cur_h:
                    return

                user32.SetWindowPos(
                    hwnd, 0,
                    new_x, new_y, new_w, new_h,
                    0x0004 | 0x0010 | 0x0040  # SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW
                )
                return
            except Exception as e:
                print(f"[WARN] native resize_delta error: {e}")

    def open_gemini_window(self) -> bool:
        if self._gemini_mgr and self._gemini_mgr.open():
            return True
        try:
            import webview
            for win in getattr(webview, "windows", []):
                if getattr(win, "title", "") == "Gemini AI":
                    win.show()
                    win.restore()
                    return True

            theme = "dark"
            try:
                from app.backend.setari import load_settings
                theme = load_settings().get("theme", "dark")
            except Exception:
                pass
            bg_color = "#171717" if theme == "dark" else "#ffffff"

            webview.create_window(
                title="Gemini AI",
                url="https://gemini.google.com/app",
                width=1040,
                height=780,
                resizable=True,
                background_color=bg_color,
                min_size=(600, 450),
            )
            return True
        except Exception as e:
            print(f"[WARN] open_gemini_window error: {e}")
            return False


def try_open_native_window(url: str) -> bool:
    """
    Incearca deschiderea ferestrei native.
    Returneaza True daca a fost lansat un proces nativ sau browser.
    Daca se foloseste pywebview, functia este blocanta pana la inchiderea ferestrei.
    """
    # 1. Incercam pywebview
    try:
        import webview
        from app.backend.server import set_window
        print(f"[INFO] Lansare fereastra nativa pywebview: {url}")

        # Determinăm culoarea de fundal inițială din setările salvate pe disc
        bg_color = "#171717"
        try:
            from app.backend.setari import load_settings
            if load_settings().get("theme") == "light":
                bg_color = "#f8fafc"
            else:
                bg_color = "#171717"
        except Exception:
            pass

        win_holder = [None]
        gemini_mgr = GeminiPanelManager(lambda: win_holder[0])
        js_api = WindowAPI(lambda: win_holder[0], gemini_mgr=gemini_mgr)
        window = webview.create_window(
            title="Arbore Tematici Academice",
            url=url,
            width=1400,
            height=900,
            resizable=True,
            min_size=(960, 620),
            background_color=bg_color,
            frameless=True,
            easy_drag=False,
            js_api=js_api,
        )
        win_holder[0] = window
        set_window(window)
        try:
            from app.backend.server import set_gemini_manager
            set_gemini_manager(gemini_mgr)
        except Exception as e:
            print(f"[WARN] set_gemini_manager: {e}")

        def on_maximized():
            js_api._is_max = True
            try:
                window.evaluate_js("document.body.classList.add('is-maximized')")
            except Exception:
                pass

        def on_restored():
            js_api._is_max = False
            try:
                window.evaluate_js("document.body.classList.remove('is-maximized')")
            except Exception:
                pass

        window.events.maximized += on_maximized
        window.events.restored += on_restored

        def on_shown():
            def _do_max():
                try:
                    window.maximize()
                except Exception:
                    pass
                on_maximized()
            threading.Timer(0.06, _do_max).start()

        window.events.shown += on_shown

        # webview.start() este apel blocant pana cand utilizatorul inchide fereastra
        webview.start()
        print("[INFO] Fereastra pywebview a fost inchisa.")
        return "webview"
    except Exception as e:
        print(f"[WARN] pywebview nu a putut fi initializat ({e}). Se incearca modul browser app...")

    # 2. Fallback: Edge sau Chrome in modul aplicatie fara bara de adrese (--app)
    browsers = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for b_path in browsers:
        if os.path.exists(b_path):
            try:
                subprocess.Popen([b_path, f"--app={url}", "--start-maximized"])
                print(f"[INFO] Lansat in modul standalone: {b_path}")
                return "browser_app"
            except Exception:
                pass

    # 3. Fallback generic: browser implicit
    print(f"[INFO] Deschidere in browserul implicit: {url}")
    webbrowser.open(url)
    return "browser_default"


def _ensure_project_venv_and_cwd():
    """Asigura rularea din folderul proiectului si cu Python-ul din .venv cand este pornit din Explorer."""
    base_dir = os.path.dirname(os.path.abspath(__file__))
    os.chdir(base_dir)
    if base_dir not in sys.path:
        sys.path.insert(0, base_dir)

    if os.environ.get("_ARBORE_VENV_REEXEC") == "1":
        return

    is_windowless = os.path.basename(sys.executable).lower() == "pythonw.exe"
    py_names = ["pythonw.exe", "python.exe"] if is_windowless else ["python.exe", "pythonw.exe"]
    candidates = [
        os.path.join(base_dir, ".venv", "Scripts", py_names[0]),
        os.path.join(base_dir, ".venv", "Scripts", py_names[1]),
        os.path.join(base_dir, "venv", "Scripts", py_names[0]),
        os.path.join(base_dir, "venv", "Scripts", py_names[1]),
        os.path.join(base_dir, ".venv", "bin", "python"),
        os.path.join(base_dir, "venv", "bin", "python"),
    ]
    cur_exe = os.path.normcase(os.path.abspath(sys.executable))
    for venv_py in candidates:
        if os.path.isfile(venv_py) and os.path.normcase(os.path.abspath(venv_py)) != cur_exe:
            env = os.environ.copy()
            env["_ARBORE_VENV_REEXEC"] = "1"
            kwargs = {"cwd": base_dir, "env": env}
            if is_windowless and sys.platform == "win32":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            code = subprocess.call([venv_py, os.path.abspath(__file__), *sys.argv[1:]], **kwargs)
            sys.exit(code)


if __name__ == "__main__":
    _ensure_project_venv_and_cwd()
    port = find_available_port(8000)
    url = f"http://{HOST}:{port}"

    print(f"[START] Pornire server pe {url}...")
    server_thread = threading.Thread(target=run_server, args=(port,), daemon=True)
    server_thread.start()

    # Asteptam ca serverul sa fie activ
    if not wait_for_server(HOST, port, timeout=6.0):
        print(f"[EROARE] Serverul nu a raspuns in timp util pe portul {port}.")
        sys.exit(1)

    print(f"[OK] Serverul este activ la {url}.")
    mode = try_open_native_window(url)

    # Daca am rulat cu pywebview, la inchiderea ferestrei aplicatia se opreste automat
    if mode == "webview":
        print("[EXIT] Aplicatia a fost oprita.")
        sys.exit(0)

    # Daca am deschis in browser extern, mentinem procesul activ pana la Ctrl+C
    print("[INFO] Aplicatia ruleaza in fundal. Apasati Ctrl+C pentru oprire.")
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        print("\n[STOP] Server oprit de utilizator.")
        sys.exit(0)
