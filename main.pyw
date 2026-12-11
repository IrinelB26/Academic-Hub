import os
import subprocess
import sys

base_dir = os.path.dirname(os.path.abspath(__file__))
os.chdir(base_dir)

candidates = [
    os.path.join(base_dir, ".venv", "Scripts", "pythonw.exe"),
    os.path.join(base_dir, "venv", "Scripts", "pythonw.exe"),
    os.path.join(base_dir, ".venv", "Scripts", "python.exe"),
    os.path.join(base_dir, "venv", "Scripts", "python.exe"),
]
py_exe = next((p for p in candidates if os.path.isfile(p)), sys.executable)
main_py = os.path.join(base_dir, "main.py")

env = os.environ.copy()
env["_ARBORE_VENV_REEXEC"] = "1"
flags = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0
subprocess.Popen([py_exe, main_py, *sys.argv[1:]], cwd=base_dir, env=env, creationflags=flags)
