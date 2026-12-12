## Installation Steps for Windows

### 1. Installing Python from the Microsoft Store

1. Open the **Microsoft Store**, search for **Python Install Manager**, and install the app.
2. Open **Python Install Manager** from the Start menu. A terminal window (*Python installation manager configuration helper*) will open and guide you through 4 prompts:
   - **Long path support (>260 characters)** — `Update setting now? [y/N]`: type `y` and press **Enter** (approve the Administrator prompt if it appears). *This setting takes full effect after the next reboot.*
   - **Add to PATH** — `Add commands directory to your PATH now? [y/N]`: type `y` and press **Enter**.
   - **Install Python runtime** — `Install CPython now? [Y/n]`: type `y` and press **Enter**, then wait for the download and extraction to finish.
   - **Online help** — `View online help? [y/N]`: type `n` and press **Enter** (once `Configuration checks completed.` appears, you can close the window).
3. **Verification:** open a **new** **Command Prompt** or **PowerShell** window (so the PATH update takes effect) and run:
   ```powershell
   py --version
   ```
   This should display the installed Python version (e.g., `Python 3.14.x`).

---

### 2. Downloading the Project

**Option A — without Git (ZIP):**
1. Click the green **Code** button on this page and select **Download ZIP**.
2. Extract the archive into a folder (e.g., on your Desktop).

**Option B — with Git:**
```powershell
git clone https://github.com/IrinelB26/Academic-Hub
cd arbore_tematici_academice
```

---

### 3. Opening a Terminal in the Project Folder

Choose one of the following methods:
- **Quickly from File Explorer:** open the project folder, click the address bar at the top, type `powershell`, and press **Enter**.
- **From the context menu (Windows 11):** right-click an empty area inside the folder → **Open in Terminal**.

---

### 4. Creating the Virtual Environment (`.venv`) and Installing Dependencies

The virtual environment is not included in the repository and only needs to be created once on your machine. In the terminal opened inside the project folder, run the following commands one by one:

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install --upgrade pip
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

> **Note:** Calling `.\.venv\Scripts\python.exe` directly avoids potential PowerShell permission issues (`ExecutionPolicy`) when activating the virtual environment.

---

### 5. Running the Application

For the first run (with a visible terminal, useful for checking status messages):

```powershell
.\.venv\Scripts\python.exe main.py
```

After the initial setup, you can also launch the application without a console window:
- by running `.\.venv\Scripts\pythonw.exe main.pyw`, or
- by double-clicking `Start_Arbore.vbs` (if the script is configured to use `.venv`).

> **Data folder (`data/location.json`):** This file comes with an empty path by default. The course syllabi are located in the `C:\academic_HUB_DATA` folder, which the application uses automatically on startup.

