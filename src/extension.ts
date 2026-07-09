import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

type DefinitionKind = 'table' | 'column' | 'view' | 'form' | 'modelDrivenApp' | 'cloudFlow';
type GuiMessage =
  | { command: 'initializeWorkspace' }
  | { command: 'askLmStudio'; prompt: string }
  | { command: 'createDefinition'; kind: DefinitionKind; request: string; publisherPrefix: string }
  | { command: 'validateDefinitions' }
  | { command: 'openSkillLibrary' }
  | { command: 'showOutput' }
  | { command: 'runPac'; action: PacAction };

type PacAction =
  | 'authList'
  | 'whoAmI'
  | 'solutionExport'
  | 'solutionImport'
  | 'solutionPack'
  | 'solutionUnpack'
  | 'solutionCheck';

interface PowerPlatformDefinition {
  $schema: string;
  kind: DefinitionKind;
  name: string;
  displayName: string;
  description?: string;
  publisherPrefix?: string;
  solution?: string;
  version: string;
  dependsOn?: string[];
  definition: Record<string, unknown>;
  pac?: Record<string, unknown>;
}

interface PacSettings {
  solutionName: string;
  solutionZip: string;
  solutionSourceFolder: string;
  managed: boolean;
  environmentUrl?: string;
  checkerOutputFolder: string;
}

const output = vscode.window.createOutputChannel('Power Platform Developer');

const defaultSkills: Record<string, string> = {
  'dataverse-tables.md': `# Dataverse Table Skill

Use this skill when creating table definitions.

Rules:
- Prefer singular logical names and plural collection names.
- Include ownership, primary name column, auditing, and searchable choices.
- Columns must include data type, display name, required level, and business purpose.
- Use publisher prefixes consistently.
- Keep deployment concerns in JSON metadata; pac commands handle solution movement.
`,
  'dataverse-views-forms.md': `# Dataverse Views and Forms Skill

Use this skill when creating views and forms.

Rules:
- Views should include columns, sort order, filter intent, and security assumptions.
- Forms should include tabs, sections, field placement, business rules, and required related tables.
- Keep generated definitions deterministic and suitable for source control review.
`,
  'model-driven-apps.md': `# Model Driven App Skill

Use this skill when creating model-driven app definitions.

Rules:
- Include sitemap areas, groups, subareas, table dependencies, roles, and navigation rationale.
- Prefer role-focused app modules over broad all-purpose apps.
- Capture app artifact dependencies so solution packaging can be validated.
`,
  'power-automate-flows.md': `# Power Automate Flow Skill

Use this skill when creating cloud flow definitions.

Rules:
- Include trigger, actions, connection references, environment variables, Dataverse tables, and failure handling.
- Avoid storing secrets in JSON.
- Describe expected owner/team and solution boundaries.
`,
  'pac-workflows.md': `# Power Platform CLI Skill

Use this skill for deployment, retrieval, and checks.

Rules:
- JSON definitions are the local design source of truth.
- pac handles environment authentication, solution export/import, solution pack/unpack, and checker runs.
- Prefer unmanaged solutions for development retrieval and managed solutions for downstream deployment.
- Commands should be repeatable and logged.
`
};

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(output);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      PowerPlatformDashboardProvider.viewType,
      new PowerPlatformDashboardProvider(context.extensionUri)
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('powerPlatformDeveloper.askLmStudio', askLmStudio),
    vscode.commands.registerCommand('powerPlatformDeveloper.initializeWorkspace', initializeWorkspace),
    vscode.commands.registerCommand('powerPlatformDeveloper.createDefinition', createDefinition),
    vscode.commands.registerCommand('powerPlatformDeveloper.validateDefinitions', validateDefinitionsCommand),
    vscode.commands.registerCommand('powerPlatformDeveloper.openSkillLibrary', openSkillLibrary),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacAuthList', () => runPacCommand(['auth', 'list'])),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacWhoAmI', () => runPacCommand(['org', 'who'])),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacSolutionExport', pacSolutionExport),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacSolutionImport', pacSolutionImport),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacSolutionPack', pacSolutionPack),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacSolutionUnpack', pacSolutionUnpack),
    vscode.commands.registerCommand('powerPlatformDeveloper.pacSolutionCheck', pacSolutionCheck)
  );
}

class PowerPlatformDashboardProvider implements vscode.WebviewViewProvider {
  static readonly viewType = 'powerPlatformDeveloper.dashboard';

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri]
    };
    webviewView.webview.html = getDashboardHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage(async (message: GuiMessage) => {
      try {
        await handleGuiMessage(message, webviewView.webview);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        await webviewView.webview.postMessage({ type: 'error', text });
        vscode.window.showErrorMessage(text);
      }
    });
  }
}

async function handleGuiMessage(message: GuiMessage, webview: vscode.Webview): Promise<void> {
  if (message.command === 'initializeWorkspace') {
    await initializeWorkspace();
    await webview.postMessage({ type: 'info', text: 'Workspace initialized.' });
    return;
  }
  if (message.command === 'askLmStudio') {
    const response = await askLmStudioWithPrompt(message.prompt);
    await webview.postMessage({ type: 'response', text: response });
    return;
  }
  if (message.command === 'createDefinition') {
    const filePath = await createDefinitionFromRequest(message.kind, message.request, message.publisherPrefix);
    await webview.postMessage({ type: 'info', text: `Created ${path.basename(filePath)}.` });
    return;
  }
  if (message.command === 'validateDefinitions') {
    const results = await validateDefinitionsForWorkspace();
    await webview.postMessage({
      type: results.length === 0 ? 'info' : 'warning',
      text: results.length === 0 ? 'All definitions are valid.' : results.join('\n')
    });
    return;
  }
  if (message.command === 'openSkillLibrary') {
    await openSkillLibrary();
    await webview.postMessage({ type: 'info', text: 'Opened skill library.' });
    return;
  }
  if (message.command === 'showOutput') {
    output.show(true);
    await webview.postMessage({ type: 'info', text: 'Opened extension output.' });
    return;
  }
  if (message.command === 'runPac') {
    await runPacAction(message.action);
    await webview.postMessage({ type: 'info', text: 'Started pac command in terminal.' });
  }
}

export function deactivate(): void {
  output.dispose();
}

async function askLmStudio(): Promise<void> {
  const prompt = await vscode.window.showInputBox({
    title: 'Ask LM Studio',
    prompt: 'Ask a Power Platform development question',
    ignoreFocusOut: true
  });
  if (!prompt) {
    return;
  }

  const response = await askLmStudioWithPrompt(prompt);
  output.clear();
  output.appendLine(response);
  output.show(true);
}

async function askLmStudioWithPrompt(prompt: string): Promise<string> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    throw new Error('Open a workspace folder before using Power Platform Developer.');
  }

  await ensureWorkspaceInitialized(workspace);
  const skills = await readSkillLibrary(workspace);
  return callLmStudio([
    systemMessage(skills),
    {
      role: 'user',
      content: prompt
    }
  ]);
}

async function initializeWorkspace(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }

  await ensureWorkspaceInitialized(workspace);
  vscode.window.showInformationMessage('Power Platform Developer workspace initialized.');
}

async function createDefinition(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }

  await ensureWorkspaceInitialized(workspace);

  const kinds: DefinitionKind[] = ['table', 'column', 'view', 'form', 'modelDrivenApp', 'cloudFlow'];
  const kind = await vscode.window.showQuickPick(
    kinds,
    {
      title: 'Create Power Platform Definition',
      placeHolder: 'Choose artifact type'
    }
  );
  if (!kind || !isDefinitionKind(kind)) {
    return;
  }

  const request = await vscode.window.showInputBox({
    title: `Create ${kind} definition`,
    prompt: 'Describe what you want built',
    ignoreFocusOut: true
  });
  if (!request) {
    return;
  }

  const publisherPrefix = await vscode.window.showInputBox({
    title: 'Publisher prefix',
    prompt: 'Use your Dataverse publisher prefix',
    value: 'new',
    ignoreFocusOut: true,
    validateInput: value => /^[a-z][a-z0-9]{1,7}$/.test(value) ? undefined : 'Use 2-8 lowercase letters/numbers, starting with a letter.'
  });
  if (!publisherPrefix) {
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Asking LM Studio to create definition...',
      cancellable: false
    },
    () => createDefinitionFromRequest(kind, request, publisherPrefix)
  );
}

async function createDefinitionFromRequest(kind: DefinitionKind, request: string, publisherPrefix: string): Promise<string> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    throw new Error('Open a workspace folder before using Power Platform Developer.');
  }

  await ensureWorkspaceInitialized(workspace);
  const skills = await readSkillLibrary(workspace);
  const schema = await fs.readFile(path.join(contextlessExtensionRoot(), 'schemas', 'powerplatform-definition.schema.json'), 'utf8').catch(() => '');
  const response = await callLmStudio([
    systemMessage(skills),
    {
      role: 'user',
      content: [
        `Create exactly one Power Platform JSON definition of kind "${kind}".`,
        `Publisher prefix: ${publisherPrefix}.`,
        `User request: ${request}`,
        'Return only valid JSON. Do not include markdown fences or explanation.',
        'The JSON must follow this schema shape:',
        schema
      ].join('\n\n')
    }
  ]);

  const parsed = parseDefinition(response);
  const validation = validateDefinition(parsed);
  if (validation.length > 0) {
    output.clear();
    output.appendLine(response);
    output.appendLine('');
    output.appendLine('Validation errors:');
    validation.forEach(item => output.appendLine(`- ${item}`));
    output.show(true);
    vscode.window.showErrorMessage('LM Studio returned JSON, but it did not pass validation. See output for details.');
    throw new Error('LM Studio returned JSON, but it did not pass validation. See output for details.');
  }

  const targetFolder = path.join(workspace.uri.fsPath, workspaceRootFolder(), 'definitions', parsed.kind);
  await fs.mkdir(targetFolder, { recursive: true });
  const filePath = path.join(targetFolder, `${safeFileName(parsed.name)}.json`);
  await fs.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  await refreshDeploymentPlan(workspace);

  const document = await vscode.workspace.openTextDocument(filePath);
  await vscode.window.showTextDocument(document);
  vscode.window.showInformationMessage(`Created ${parsed.kind} definition: ${parsed.name}`);
  return filePath;
}

async function validateDefinitionsCommand(): Promise<void> {
  await validateDefinitionsForWorkspace();
}

async function validateDefinitionsForWorkspace(): Promise<string[]> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    throw new Error('Open a workspace folder before using Power Platform Developer.');
  }

  await ensureWorkspaceInitialized(workspace);
  const results = await validateWorkspaceDefinitions(workspace);
  await refreshDeploymentPlan(workspace);

  output.clear();
  if (results.length === 0) {
    output.appendLine('All Power Platform definitions are valid.');
    vscode.window.showInformationMessage('All Power Platform definitions are valid.');
  } else {
    output.appendLine('Definition validation issues:');
    results.forEach(result => output.appendLine(`- ${result}`));
    vscode.window.showWarningMessage(`${results.length} definition validation issue(s). See output.`);
  }
  output.show(true);
  return results;
}

async function openSkillLibrary(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }

  await ensureWorkspaceInitialized(workspace);
  const skillsFolder = vscode.Uri.file(path.join(workspace.uri.fsPath, workspaceRootFolder(), 'skills'));
  await vscode.commands.executeCommand('vscode.openFolder', skillsFolder, { forceNewWindow: false });
}

async function pacSolutionExport(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }
  const settings = await readPacSettings(workspace);
  const args = [
    'solution',
    'export',
    '--name',
    settings.solutionName,
    '--path',
    settings.solutionZip,
    '--managed',
    String(settings.managed)
  ];
  if (settings.environmentUrl) {
    args.push('--environment', settings.environmentUrl);
  }
  runPacCommand(args, workspace);
}

async function pacSolutionImport(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }
  const settings = await readPacSettings(workspace);
  const args = ['solution', 'import', '--path', settings.solutionZip];
  if (settings.environmentUrl) {
    args.push('--environment', settings.environmentUrl);
  }
  runPacCommand(args, workspace);
}

async function pacSolutionPack(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }
  const settings = await readPacSettings(workspace);
  runPacCommand([
    'solution',
    'pack',
    '--folder',
    settings.solutionSourceFolder,
    '--zipfile',
    settings.solutionZip,
    '--packagetype',
    settings.managed ? 'Managed' : 'Unmanaged'
  ], workspace);
}

async function pacSolutionUnpack(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }
  const settings = await readPacSettings(workspace);
  runPacCommand([
    'solution',
    'unpack',
    '--zipfile',
    settings.solutionZip,
    '--folder',
    settings.solutionSourceFolder,
    '--packagetype',
    settings.managed ? 'Managed' : 'Unmanaged'
  ], workspace);
}

async function pacSolutionCheck(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }
  const settings = await readPacSettings(workspace);
  const args = [
    'solution',
    'check',
    '--path',
    settings.solutionZip,
    '--outputDirectory',
    settings.checkerOutputFolder
  ];
  if (settings.environmentUrl) {
    args.push('--environment', settings.environmentUrl);
  }
  runPacCommand(args, workspace);
}

async function runPacAction(action: PacAction): Promise<void> {
  switch (action) {
    case 'authList':
      runPacCommand(['auth', 'list']);
      return;
    case 'whoAmI':
      runPacCommand(['org', 'who']);
      return;
    case 'solutionExport':
      await pacSolutionExport();
      return;
    case 'solutionImport':
      await pacSolutionImport();
      return;
    case 'solutionPack':
      await pacSolutionPack();
      return;
    case 'solutionUnpack':
      await pacSolutionUnpack();
      return;
    case 'solutionCheck':
      await pacSolutionCheck();
      return;
  }
}

function runPacCommand(args: string[], workspace?: vscode.WorkspaceFolder): void {
  const folder = workspace ?? getWorkspaceFolder();
  const cwd = folder?.uri.fsPath;
  const executable = vscode.workspace.getConfiguration('powerPlatformDeveloper').get<string>('pac.executable', 'pac');
  const terminal = vscode.window.createTerminal({
    name: 'Power Platform CLI',
    cwd
  });
  terminal.show();
  terminal.sendText([quoteShell(executable), ...args.map(quoteShell)].join(' '));
}

async function ensureWorkspaceInitialized(workspace: vscode.WorkspaceFolder): Promise<void> {
  const root = path.join(workspace.uri.fsPath, workspaceRootFolder());
  const skillsFolder = path.join(root, 'skills');
  const definitionsFolder = path.join(root, 'definitions');
  const plansFolder = path.join(root, 'plans');
  await fs.mkdir(skillsFolder, { recursive: true });
  await fs.mkdir(definitionsFolder, { recursive: true });
  await fs.mkdir(plansFolder, { recursive: true });

  for (const [fileName, content] of Object.entries(defaultSkills)) {
    const target = path.join(skillsFolder, fileName);
    if (!(await exists(target))) {
      await fs.writeFile(target, content, 'utf8');
    }
  }

  const settingsPath = path.join(root, 'pac-settings.json');
  if (!(await exists(settingsPath))) {
    const rootFolder = workspaceRootFolder();
    const defaults: PacSettings = {
      solutionName: 'PowerPlatformDeveloper',
      solutionZip: path.join(rootFolder, 'solutions', 'PowerPlatformDeveloper.zip'),
      solutionSourceFolder: path.join(rootFolder, 'solutions', 'src'),
      managed: false,
      checkerOutputFolder: path.join(rootFolder, 'checker-output')
    };
    await fs.mkdir(path.join(workspace.uri.fsPath, rootFolder, 'solutions'), { recursive: true });
    await fs.writeFile(settingsPath, `${JSON.stringify(defaults, null, 2)}\n`, 'utf8');
  }

  await refreshDeploymentPlan(workspace);
}

async function readSkillLibrary(workspace: vscode.WorkspaceFolder): Promise<string> {
  const folder = path.join(workspace.uri.fsPath, workspaceRootFolder(), 'skills');
  const files = await listFiles(folder, '.md');
  const contents = await Promise.all(files.map(async file => {
    const text = await fs.readFile(file, 'utf8');
    return `--- ${path.basename(file)} ---\n${text}`;
  }));
  return contents.join('\n\n');
}

async function validateWorkspaceDefinitions(workspace: vscode.WorkspaceFolder): Promise<string[]> {
  const definitionsFolder = path.join(workspace.uri.fsPath, workspaceRootFolder(), 'definitions');
  const files = await listFiles(definitionsFolder, '.json');
  const issues: string[] = [];

  for (const file of files) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as PowerPlatformDefinition;
      validateDefinition(parsed).forEach(issue => issues.push(`${relativeToWorkspace(workspace, file)}: ${issue}`));
    } catch (error) {
      issues.push(`${relativeToWorkspace(workspace, file)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return issues;
}

async function refreshDeploymentPlan(workspace: vscode.WorkspaceFolder): Promise<void> {
  const root = path.join(workspace.uri.fsPath, workspaceRootFolder());
  const definitionsFolder = path.join(root, 'definitions');
  const files = await listFiles(definitionsFolder, '.json').catch(() => []);
  const definitions: PowerPlatformDefinition[] = [];

  for (const file of files) {
    try {
      const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as PowerPlatformDefinition;
      if (validateDefinition(parsed).length === 0) {
        definitions.push(parsed);
      }
    } catch {
      // Invalid files are reported by the validation command.
    }
  }

  const plan = {
    generatedAt: new Date().toISOString(),
    source: `${workspaceRootFolder()}/definitions`,
    pacSettings: `${workspaceRootFolder()}/pac-settings.json`,
    summary: definitions.reduce<Record<string, number>>((accumulator, definition) => {
      accumulator[definition.kind] = (accumulator[definition.kind] ?? 0) + 1;
      return accumulator;
    }, {}),
    deploymentOrder: definitions
      .slice()
      .sort((left, right) => kindRank(left.kind) - kindRank(right.kind) || left.name.localeCompare(right.name))
      .map(definition => ({
        kind: definition.kind,
        name: definition.name,
        displayName: definition.displayName,
        solution: definition.solution,
        dependsOn: definition.dependsOn ?? [],
        pac: definition.pac ?? {}
      })),
    pacCommands: [
      'pac auth list',
      'pac org who',
      'pac solution export --name <solutionName> --path <solutionZip> --managed false',
      'pac solution unpack --zipfile <solutionZip> --folder <solutionSourceFolder> --packagetype Unmanaged',
      'pac solution pack --folder <solutionSourceFolder> --zipfile <solutionZip> --packagetype Unmanaged',
      'pac solution check --path <solutionZip> --outputDirectory <checkerOutputFolder>',
      'pac solution import --path <solutionZip>'
    ]
  };

  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'deployment-plan.json'), `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
}

function validateDefinition(definition: PowerPlatformDefinition): string[] {
  const issues: string[] = [];
  if (!definition || typeof definition !== 'object') {
    return ['Definition must be a JSON object.'];
  }
  if (!definition.$schema || typeof definition.$schema !== 'string') {
    issues.push('Missing string property "$schema".');
  }
  if (!['table', 'column', 'view', 'form', 'modelDrivenApp', 'cloudFlow'].includes(definition.kind)) {
    issues.push('Property "kind" must be one of table, column, view, form, modelDrivenApp, cloudFlow.');
  }
  if (!definition.name || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(definition.name)) {
    issues.push('Property "name" must start with a letter and contain only letters, numbers, and underscores.');
  }
  if (!definition.displayName || typeof definition.displayName !== 'string') {
    issues.push('Missing string property "displayName".');
  }
  if (!definition.version || !/^\d+\.\d+\.\d+$/.test(definition.version)) {
    issues.push('Property "version" must use semantic format like 1.0.0.');
  }
  if (!definition.definition || typeof definition.definition !== 'object' || Array.isArray(definition.definition)) {
    issues.push('Property "definition" must be an object.');
  }
  if (definition.publisherPrefix && !/^[a-z][a-z0-9]{1,7}$/.test(definition.publisherPrefix)) {
    issues.push('Property "publisherPrefix" must be 2-8 lowercase letters/numbers, starting with a letter.');
  }
  return issues;
}

async function readPacSettings(workspace: vscode.WorkspaceFolder): Promise<PacSettings> {
  await ensureWorkspaceInitialized(workspace);
  const settingsPath = path.join(workspace.uri.fsPath, workspaceRootFolder(), 'pac-settings.json');
  return JSON.parse(await fs.readFile(settingsPath, 'utf8')) as PacSettings;
}

async function callLmStudio(messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>): Promise<string> {
  const config = vscode.workspace.getConfiguration('powerPlatformDeveloper');
  const endpoint = config.get<string>('lmStudio.endpoint', 'http://localhost:1234/v1/chat/completions');
  const model = config.get<string>('lmStudio.model', 'local-model');
  const temperature = config.get<number>('lmStudio.temperature', 0.2);

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      stream: false
    })
  });

  if (!response.ok) {
    throw new Error(`LM Studio request failed: ${response.status} ${response.statusText}\n${await response.text()}`);
  }

  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: string }; text?: string }>;
  };
  const content = payload.choices?.[0]?.message?.content ?? payload.choices?.[0]?.text;
  if (!content) {
    throw new Error('LM Studio response did not include message content.');
  }
  return content.trim();
}

function systemMessage(skills: string): { role: 'system'; content: string } {
  return {
    role: 'system',
    content: [
      'You are a senior Power Platform developer working inside VS Code.',
      'Use the markdown skill library as project guidance.',
      'Prefer deterministic, source-controlled JSON definitions.',
      'Never include secrets. Use environment variables and connection references for environment-specific values.',
      '',
      skills
    ].join('\n')
  };
}

function parseDefinition(text: string): PowerPlatformDefinition {
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const jsonText = firstBrace >= 0 && lastBrace > firstBrace ? cleaned.slice(firstBrace, lastBrace + 1) : cleaned;
  return JSON.parse(jsonText) as PowerPlatformDefinition;
}

function getWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    vscode.window.showErrorMessage('Open a workspace folder before using Power Platform Developer.');
  }
  return folder;
}

function workspaceRootFolder(): string {
  return vscode.workspace.getConfiguration('powerPlatformDeveloper').get<string>('workspaceRootFolder', '.powerplatform-developer');
}

function contextlessExtensionRoot(): string {
  return path.resolve(__dirname, '..');
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function listFiles(folder: string, extension: string): Promise<string[]> {
  if (!(await exists(folder))) {
    return [];
  }
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async entry => {
    const fullPath = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      return listFiles(fullPath, extension);
    }
    return entry.isFile() && entry.name.toLowerCase().endsWith(extension) ? [fullPath] : [];
  }));
  return nested.flat();
}

function kindRank(kind: DefinitionKind): number {
  return {
    table: 10,
    column: 20,
    view: 30,
    form: 40,
    modelDrivenApp: 50,
    cloudFlow: 60
  }[kind];
}

function isDefinitionKind(value: string): value is DefinitionKind {
  return ['table', 'column', 'view', 'form', 'modelDrivenApp', 'cloudFlow'].includes(value);
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function relativeToWorkspace(workspace: vscode.WorkspaceFolder, filePath: string): string {
  return path.relative(workspace.uri.fsPath, filePath).replace(/\\/g, '/');
}

function quoteShell(value: string): string {
  if (/^[a-zA-Z0-9_./:=-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '`"')}"`;
}

function getDashboardHtml(webview: vscode.Webview): string {
  const nonce = getNonce();
  const cspSource = webview.cspSource;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} https:; style-src 'unsafe-inline' ${cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Power Platform Developer</title>
  <style>
    :root {
      color-scheme: dark light;
    }
    body {
      margin: 0;
      padding: 12px;
      color: var(--vscode-foreground);
      background: var(--vscode-sideBar-background);
      font: 12px/1.45 var(--vscode-font-family);
    }
    h2 {
      margin: 0 0 12px;
      font-size: 13px;
      font-weight: 650;
    }
    h3 {
      margin: 0 0 8px;
      font-size: 12px;
      font-weight: 650;
      color: var(--vscode-sideBarSectionHeader-foreground);
    }
    section {
      padding: 12px 0;
      border-top: 1px solid var(--vscode-sideBarSectionHeader-border, var(--vscode-panel-border));
    }
    section:first-of-type {
      border-top: 0;
      padding-top: 0;
    }
    label {
      display: block;
      margin: 8px 0 4px;
      color: var(--vscode-descriptionForeground);
    }
    textarea,
    input,
    select {
      width: 100%;
      box-sizing: border-box;
      border: 1px solid var(--vscode-input-border, transparent);
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border-radius: 4px;
      padding: 7px;
      font: inherit;
    }
    textarea {
      min-height: 82px;
      resize: vertical;
    }
    button {
      width: 100%;
      margin-top: 8px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      padding: 7px 8px;
      color: var(--vscode-button-foreground);
      background: var(--vscode-button-background);
      font: inherit;
      cursor: pointer;
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .secondary {
      color: var(--vscode-button-secondaryForeground);
      background: var(--vscode-button-secondaryBackground);
    }
    .secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .row {
      display: grid;
      grid-template-columns: 1fr 82px;
      gap: 8px;
      align-items: end;
    }
    .grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .status {
      white-space: pre-wrap;
      margin-top: 10px;
      min-height: 22px;
      padding: 8px;
      border-radius: 4px;
      color: var(--vscode-outputView-foreground, var(--vscode-foreground));
      background: var(--vscode-editorWidget-background);
      border: 1px solid var(--vscode-editorWidget-border, transparent);
    }
    .muted {
      color: var(--vscode-descriptionForeground);
    }
  </style>
</head>
<body>
  <h2>Power Platform Developer</h2>

  <section>
    <h3>LM Studio</h3>
    <label for="assistantPrompt">Prompt</label>
    <textarea id="assistantPrompt" placeholder="Ask about a table, flow, app, deployment, or Dataverse pattern."></textarea>
    <button id="askButton" title="Send prompt to the local LM Studio endpoint">Ask Local Model</button>
  </section>

  <section>
    <h3>Create Definition</h3>
    <div class="row">
      <div>
        <label for="definitionKind">Type</label>
        <select id="definitionKind">
          <option value="table">Table</option>
          <option value="column">Column</option>
          <option value="view">View</option>
          <option value="form">Form</option>
          <option value="modelDrivenApp">Model-Driven App</option>
          <option value="cloudFlow">Cloud Flow</option>
        </select>
      </div>
      <div>
        <label for="publisherPrefix">Prefix</label>
        <input id="publisherPrefix" value="new" maxlength="8">
      </div>
    </div>
    <label for="definitionRequest">Request</label>
    <textarea id="definitionRequest" placeholder="Create an Account Request table with status choices and auditing."></textarea>
    <button id="createButton" title="Generate and save a JSON definition in the workspace">Create JSON</button>
  </section>

  <section>
    <h3>Workspace</h3>
    <div class="grid">
      <button id="initButton" class="secondary" title="Create skills, definitions, pac settings, and deployment plan folders">Initialize</button>
      <button id="validateButton" class="secondary" title="Validate all JSON definitions and refresh deployment plan">Validate</button>
      <button id="skillsButton" class="secondary" title="Open the markdown skills folder">Skills</button>
      <button id="outputButton" class="secondary" title="Show extension output">Output</button>
    </div>
  </section>

  <section>
    <h3>Power Platform CLI</h3>
    <div class="grid">
      <button data-pac="authList" class="secondary">Auth</button>
      <button data-pac="whoAmI" class="secondary">Who</button>
      <button data-pac="solutionExport" class="secondary">Export</button>
      <button data-pac="solutionImport" class="secondary">Import</button>
      <button data-pac="solutionPack" class="secondary">Pack</button>
      <button data-pac="solutionUnpack" class="secondary">Unpack</button>
    </div>
    <button data-pac="solutionCheck" class="secondary">Run Solution Checker</button>
  </section>

  <section>
    <h3>Status</h3>
    <div id="status" class="status muted">Ready.</div>
  </section>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const status = document.getElementById('status');

    function setStatus(text, kind) {
      status.textContent = text;
      status.className = 'status' + (kind ? ' ' + kind : '');
    }

    function post(command, payload = {}) {
      setStatus('Working...', 'muted');
      vscode.postMessage({ command, ...payload });
    }

    document.getElementById('askButton').addEventListener('click', () => {
      const prompt = document.getElementById('assistantPrompt').value.trim();
      if (!prompt) {
        setStatus('Enter a prompt first.', 'muted');
        return;
      }
      post('askLmStudio', { prompt });
    });

    document.getElementById('createButton').addEventListener('click', () => {
      const kind = document.getElementById('definitionKind').value;
      const publisherPrefix = document.getElementById('publisherPrefix').value.trim();
      const request = document.getElementById('definitionRequest').value.trim();
      if (!/^[a-z][a-z0-9]{1,7}$/.test(publisherPrefix)) {
        setStatus('Publisher prefix must be 2-8 lowercase letters/numbers.', 'muted');
        return;
      }
      if (!request) {
        setStatus('Describe the definition to create.', 'muted');
        return;
      }
      post('createDefinition', { kind, publisherPrefix, request });
    });

    document.getElementById('initButton').addEventListener('click', () => post('initializeWorkspace'));
    document.getElementById('validateButton').addEventListener('click', () => post('validateDefinitions'));
    document.getElementById('skillsButton').addEventListener('click', () => post('openSkillLibrary'));
    document.getElementById('outputButton').addEventListener('click', () => post('showOutput'));
    document.querySelectorAll('[data-pac]').forEach(button => {
      button.addEventListener('click', () => post('runPac', { action: button.dataset.pac }));
    });

    window.addEventListener('message', event => {
      const message = event.data;
      setStatus(message.text || 'Done.', message.type === 'error' ? '' : 'muted');
    });
  </script>
</body>
</html>`;
}

function getNonce(): string {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let text = '';
  for (let i = 0; i < 32; i += 1) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}
