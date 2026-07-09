# Power Platform Developer

Power Platform Developer is a VS Code extension scaffold that connects to LM Studio through its local OpenAI-compatible endpoint, keeps Power Platform work as JSON definitions in the active workspace, and wraps the Power Platform CLI (`pac`) for retrieval, deployment, and checks.

## What It Creates

Run **Power Platform Developer: Initialize Workspace** in a project to create:

- `.powerplatform-developer/skills/*.md` - markdown skill library used as model context.
- `.powerplatform-developer/definitions/**/*.json` - source-controlled definitions for tables, columns, views, forms, model-driven apps, and cloud flows.
- `.powerplatform-developer/pac-settings.json` - local defaults for solution commands.
- `.powerplatform-developer/deployment-plan.json` - a generated deployment plan derived from JSON definitions.

## LM Studio

Start LM Studio's local server, load a model, and ensure the endpoint is available at:

```text
http://localhost:1234/v1/chat/completions
```

You can override the endpoint and model in VS Code settings:

- `powerPlatformDeveloper.lmStudio.endpoint`
- `powerPlatformDeveloper.lmStudio.model`
- `powerPlatformDeveloper.lmStudio.temperature`

## Commands

The extension also adds a **Power Platform** icon to the VS Code Activity Bar. Open it to use the GUI for LM Studio prompts, JSON definition generation, workspace validation, skills, and Power Platform CLI actions.

- **Ask LM Studio** - Sends a Power Platform question to the local model with markdown skills as context.
- **Create Power Platform Definition** - Uses LM Studio to generate a JSON artifact in the workspace.
- **Validate Definitions** - Checks JSON definitions and refreshes the deployment plan.
- **Open Skill Library** - Opens the workspace skill folder.
- **pac auth list**
- **pac org who**
- **pac solution export**
- **pac solution import**
- **pac solution pack**
- **pac solution unpack**
- **pac solution check**

## Development

```powershell
npm install
npm run compile
```

Press `F5` in VS Code to launch an Extension Development Host.

## Install Locally

Package and install the extension:

```powershell
npx @vscode/vsce package --allow-missing-repository
code --install-extension .\power-platform-developer-0.0.1.vsix --force
```

Reload VS Code after installing. The **Power Platform** icon appears on the far-left Activity Bar.
