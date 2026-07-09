import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

type DefinitionKind = 'table' | 'column' | 'view' | 'form' | 'modelDrivenApp' | 'cloudFlow';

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

export function deactivate(): void {
  output.dispose();
}

async function askLmStudio(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
  }

  await ensureWorkspaceInitialized(workspace);
  const prompt = await vscode.window.showInputBox({
    title: 'Ask LM Studio',
    prompt: 'Ask a Power Platform development question',
    ignoreFocusOut: true
  });
  if (!prompt) {
    return;
  }

  const skills = await readSkillLibrary(workspace);
  const response = await callLmStudio([
    systemMessage(skills),
    {
      role: 'user',
      content: prompt
    }
  ]);

  output.clear();
  output.appendLine(response);
  output.show(true);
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
  if (!kind) {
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

  const skills = await readSkillLibrary(workspace);
  const schema = await fs.readFile(path.join(contextlessExtensionRoot(), 'schemas', 'powerplatform-definition.schema.json'), 'utf8').catch(() => '');
  const response = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Asking LM Studio to create definition...',
      cancellable: false
    },
    () => callLmStudio([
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
    ])
  );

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
    return;
  }

  const targetFolder = path.join(workspace.uri.fsPath, workspaceRootFolder(), 'definitions', parsed.kind);
  await fs.mkdir(targetFolder, { recursive: true });
  const filePath = path.join(targetFolder, `${safeFileName(parsed.name)}.json`);
  await fs.writeFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  await refreshDeploymentPlan(workspace);

  const document = await vscode.workspace.openTextDocument(filePath);
  await vscode.window.showTextDocument(document);
  vscode.window.showInformationMessage(`Created ${parsed.kind} definition: ${parsed.name}`);
}

async function validateDefinitionsCommand(): Promise<void> {
  const workspace = getWorkspaceFolder();
  if (!workspace) {
    return;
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
