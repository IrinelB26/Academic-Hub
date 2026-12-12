**Academic Hub** is an interactive AI-powered desktop application designed to transform university course syllabi (in PDF format) into an interactive knowledge graph, a Gantt-style study planner, and a centralized hub for academic resources.

Using a multi-agent architecture (powered by Google Gemini), the application automatically extracts topics, competencies, bibliography, and activities from PDF files, determines prerequisite relationships between courses and subjects, and allows users to refine them via natural language commands.

![Academic Hub](https://lh3.googleusercontent.com/d/1_O98KPuQgmEAFDNq9R0qQYmdf3a-w3em)

---

## Key Features

### 1. Interactive Canvas & Dependency Graph
- Node-based visualization for **Courses**, **Activities**, and **Topics**, in both **Global** and **Canvas** modes.
- Automatic visual connections between subjects based on prerequisite relationships identified by the AI agents.
- Support for notes (`NOTE`), groups (`GROUP`), quick search (`Search`), zoom, and smooth navigation.

### 2. Multi-Agent System & Command Center
The application uses a pipeline of 3 specialized AI agents coordinated by an **Orchestrator**:
1. **Topic Extractor:** Analyzes PDF course syllabi and extracts courses, topics, hours, competencies, and bibliography in a structured format.
2. **Prerequisite Sequencer:** Determines the logical learning order and generates dependency links between topics.
3. **Bibliographic Critic:** Reviews and validates the generated graph edges for academic coherence.

Through the **Command Center**, you can monitor progress in real time, set a time budget, and correct the agents via chat (e.g., *"topic X should be learned after topic Y"*).

### 3. Detailed Course Management
Each course has a comprehensive view organized into tabs:
- **General:** Markdown-formatted description, tags (Bachelor's/Master's, Year, Semester), and required software and hardware.
- **Academic Structure:** Competencies, Objectives, Prerequisites/Conditions, Concepts, Lectures, Seminars, Labs, Projects & Assignments, Bibliography, Attached Files, and Connections.
- **Progress Tracking:** Tracks total hours and completion percentage.

### 4. Study Planner (Gantt Chart)
- Automatically generates a study schedule that respects prerequisite relationships between courses.
- Flexible configuration: study days per week, study hours per day, start time, start date, and days off / holidays.
- Automatic calculation of estimated working/calendar days, completion date, and remaining hours.

---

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

> **Data folder (`data/location.json`):** This file comes with an empty or wrong path by default. If the application does not start make sure to add a existing folder path on your computer.

---

##  User Guide

### Step 1: Configure AI Agents
1. Open the application and click the **SETTINGS** button in the top bar.
2. Go to the **Agents** tab.
3. Enter your **Google Gemini API Key** for each agent (*Extractor*, *Sequencer*, *Critic*), select the desired model, and click **TEST** to verify the connection.
4. Click **SAVE**.

### Step 2: Import Course Syllabi (PDF)
1. Open the left sidebar (the sidebar icon in the top-left corner).
2. Click **PDFS** to select/upload PDF course syllabi, then click **EXTRACT TEXT** (or use **+ ADD** to add courses manually).
3. Check the desired courses in the **EXTRACTED COURSES** tree (*Bachelor's / Master's -> Year -> Semester*) to display them on the canvas.

### Step 3: Generate the Graph & Refine with AI
1. Click **RESUME** in the bottom bar to start the automated agent analysis.
2. Click **▲ DETAILS** to open the **Command Center** and monitor the progress of the 3 stages (*Topic Extractor*, *Prerequisite Sequencer*, *Bibliographic Critic*).
3. If you want to modify a dependency relationship, type your instruction in the **Correct Agents** field and click **SEND**.

### Step 4: Explore & Plan
- Click any course on the canvas to view and edit its description, topics, files, and required software and hardware.
- Click **GANTT** in the top bar, configure your study days, daily study hours, and days off, and view your complete learning schedule.
