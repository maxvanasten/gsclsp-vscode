import * as fs from "fs";
import * as https from "https";
import * as path from "path";
import * as vscode from "vscode";
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  Trace
} from "vscode-languageclient/node";

const GSCLSP_REPO = "maxvanasten/gsclsp";
const GSCP_REPO = "maxvanasten/gscp";
const UPDATE_CHECK_KEY = "gsclsp.lastUpdateCheck";
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

type AssetInfo = {
  assetName: string;
  destinationName: string;
  platform: string;
  arch: string;
};

type ReleaseInfo = {
  tag: string;
  assets: Set<string>;
};

type UpdateOptions = {
  checkLatest: boolean;
  forceUpdate: boolean;
};

function resolveAssetName(baseName: "gsclsp" | "gscp"): AssetInfo | null {
  const platform = process.platform;
  const arch = process.arch;

  if (platform === "win32") {
    if (arch !== "x64") {
      return null;
    }
    return {
      assetName: `${baseName}-win32-x64.exe`,
      destinationName: `${baseName}.exe`,
      platform,
      arch
    };
  }

  if (platform === "darwin" || platform === "linux") {
    if (arch !== "x64" && arch !== "arm64") {
      return null;
    }
    return {
      assetName: `${baseName}-${platform}-${arch}`,
      destinationName: `${baseName}-${platform}-${arch}`,
      platform,
      arch
    };
  }

  return null;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function ensureExecutable(filePath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  await fs.promises.chmod(filePath, 0o755);
}

function downloadToTemp(url: string, destination: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const tempPath = `${destination}.tmp`;

    const request = https.get(
      url,
      {
        headers: {
          "User-Agent": "gsclsp-vscode"
        }
      },
      (response) => {
        if (!response.statusCode) {
          reject(new Error("Download failed: empty status"));
          return;
        }

        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          downloadToTemp(response.headers.location, destination).then(resolve).catch(reject);
          return;
        }

        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Download failed: ${response.statusCode}`));
          return;
        }

        const fileStream = fs.createWriteStream(tempPath);
        response.pipe(fileStream);

        fileStream.on("finish", () => {
          fileStream.close(() => {
            resolve(tempPath);
          });
        });

        fileStream.on("error", (error) => {
          reject(error);
        });
      }
    );

    request.on("error", (error) => {
      reject(error);
    });
  });
}

function fetchJson<T>(url: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      {
        headers: {
          "User-Agent": "gsclsp-vscode",
          Accept: "application/vnd.github+json"
        }
      },
      (response) => {
        if (!response.statusCode) {
          reject(new Error("Request failed: empty status"));
          return;
        }

        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.resume();
          fetchJson<T>(response.headers.location).then(resolve).catch(reject);
          return;
        }

        if (response.statusCode !== 200) {
          response.resume();
          reject(new Error(`Request failed: ${response.statusCode}`));
          return;
        }

        let data = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(data) as T);
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    request.on("error", (error) => {
      reject(error);
    });
  });
}

async function fetchLatestRelease(repo: string): Promise<ReleaseInfo> {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const payload = await fetchJson<{
    tag_name?: string;
    assets?: Array<{ name?: string }>;
  }>(url);
  const tag = payload.tag_name?.trim();
  if (!tag) {
    throw new Error("Latest release missing tag_name");
  }
  const assets = new Set<string>();
  for (const asset of payload.assets ?? []) {
    if (asset.name) {
      assets.add(asset.name);
    }
  }
  return { tag, assets };
}

async function readVersion(filePath: string): Promise<string | null> {
  try {
    const content = await fs.promises.readFile(filePath, "utf8");
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

async function writeVersion(filePath: string, version: string): Promise<void> {
  await fs.promises.writeFile(filePath, `${version}\n`, "utf8");
}

async function downloadAssetToTemp(
  repo: string,
  assetName: string,
  destination: string,
  title: string
): Promise<string> {
  const url = `https://github.com/${repo}/releases/latest/download/${assetName}`;
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title
    },
    async () => {
      return downloadToTemp(url, destination);
    }
  );
}

async function moveTempIntoPlace(
  tempPath: string,
  destination: string,
  pendingPath: string,
  outputChannel: vscode.OutputChannel
): Promise<boolean> {
  try {
    await fs.promises.rename(tempPath, destination);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`Failed to replace ${path.basename(destination)}: ${message}`);
    if (tempPath === pendingPath) {
      return false;
    }
    try {
      await fs.promises.rename(tempPath, pendingPath);
      outputChannel.appendLine(
        `Staged ${path.basename(destination)} update for next activation: ${pendingPath}`
      );
    } catch (pendingError) {
      const pendingMessage =
        pendingError instanceof Error ? pendingError.message : String(pendingError);
      outputChannel.appendLine(`Failed to stage update: ${pendingMessage}`);
    }
    return false;
  }
}

async function ensureBinary(
  repo: string,
  baseName: "gsclsp" | "gscp",
  storageDir: string,
  outputChannel: vscode.OutputChannel,
  options: UpdateOptions
): Promise<string> {
  const asset = resolveAssetName(baseName);
  if (!asset) {
    throw new Error(`Unsupported platform or architecture: ${process.platform} ${process.arch}`);
  }

  const destination = path.join(storageDir, asset.destinationName);
  const versionPath = path.join(storageDir, `${baseName}.version`);
  const pendingPath = path.join(storageDir, `${baseName}.pending`);
  const pendingVersionPath = path.join(storageDir, `${baseName}.pending.version`);
  const { checkLatest, forceUpdate } = options;

  const legacyPath = path.join(storageDir, asset.assetName);
  if (process.platform === "win32" && (await fileExists(legacyPath))) {
    await fs.promises.rename(legacyPath, destination);
  }

  if (await fileExists(pendingPath)) {
    outputChannel.appendLine(`Applying pending ${baseName} update...`);
    const applied = await moveTempIntoPlace(pendingPath, destination, pendingPath, outputChannel);
    if (applied) {
      await ensureExecutable(destination);
      const pendingVersion = await readVersion(pendingVersionPath);
      if (pendingVersion) {
        await writeVersion(versionPath, pendingVersion);
        await fs.promises.rm(pendingVersionPath, { force: true });
      }
    }
  }
  const existing = await fileExists(destination);
  if (existing && !checkLatest && !forceUpdate) {
    return destination;
  }
  let latest: ReleaseInfo | null = null;
  if (checkLatest) {
    try {
      latest = await fetchLatestRelease(repo);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outputChannel.appendLine(`Failed to check latest ${baseName} release: ${message}`);
    }
  }

  if (latest && latest.assets.size > 0 && !latest.assets.has(asset.assetName)) {
    outputChannel.appendLine(
      `Latest ${baseName} release (${latest.tag}) missing ${asset.assetName}; skipping update.`
    );
    if (existing) {
      return destination;
    }
    throw new Error(`No ${baseName} binary available for ${asset.platform} ${asset.arch}`);
  }

  if (existing && latest && !forceUpdate) {
    const localVersion = await readVersion(versionPath);
    if (localVersion === latest.tag) {
      return destination;
    }
  }

  if (existing && !latest && !forceUpdate) {
    return destination;
  }

  await fs.promises.mkdir(storageDir, { recursive: true });
  const action = existing ? "Updating" : "Downloading";
  outputChannel.appendLine(`${action} ${baseName} (${asset.assetName})...`);
  const tempPath = await downloadAssetToTemp(
    repo,
    asset.assetName,
    destination,
    `${action} ${baseName}...`
  );
  const applied = await moveTempIntoPlace(tempPath, destination, pendingPath, outputChannel);
  if (applied) {
    await ensureExecutable(destination);
    if (latest) {
      await writeVersion(versionPath, latest.tag);
      outputChannel.appendLine(`${baseName} updated to ${latest.tag}`);
    } else {
      outputChannel.appendLine(`${baseName} downloaded to ${destination}`);
    }
  } else if (latest) {
    await writeVersion(pendingVersionPath, latest.tag);
    outputChannel.appendLine(
      `${baseName} update staged; it will be applied on next activation.`
    );
  }
  return destination;
}

function getTraceSetting(): Trace {
  const config = vscode.workspace.getConfiguration("gsclsp");
  const trace = config.get<string>("trace.server", "off");
  if (trace === "messages") {
    return Trace.Messages;
  }
  if (trace === "verbose") {
    return Trace.Verbose;
  }
  return Trace.Off;
}

async function resolveServerPath(
  context: vscode.ExtensionContext,
  outputChannel: vscode.OutputChannel,
  options: UpdateOptions
): Promise<{ serverPath: string; pathPrefix?: string }> {
  const config = vscode.workspace.getConfiguration("gsclsp");
  const configuredPath = config.get<string>("path");
  if (configuredPath && configuredPath.trim().length > 0) {
    outputChannel.appendLine(
      `Using gsclsp from setting: ${configuredPath} (auto-update disabled)`
    );
    return { serverPath: configuredPath, pathPrefix: path.dirname(configuredPath) };
  }

  const storageDir = context.globalStorageUri.fsPath;
  const serverPath = await ensureBinary(GSCLSP_REPO, "gsclsp", storageDir, outputChannel, options);
  await ensureBinary(GSCP_REPO, "gscp", storageDir, outputChannel, options);
  return { serverPath, pathPrefix: storageDir };
}

function getUpdateOptions(
  context: vscode.ExtensionContext,
  forceUpdate: boolean
): UpdateOptions {
  if (forceUpdate) {
    return { checkLatest: true, forceUpdate: true };
  }

  const config = vscode.workspace.getConfiguration("gsclsp");
  const enabled = config.get<boolean>("updates.enabled", true);
  const mode = config.get<string>("updates.check", "always");
  if (!enabled || mode === "never") {
    return { checkLatest: false, forceUpdate: false };
  }

  if (mode === "always") {
    void context.globalState.update(UPDATE_CHECK_KEY, Date.now());
    return { checkLatest: true, forceUpdate: false };
  }

  const lastCheck = context.globalState.get<number>(UPDATE_CHECK_KEY) ?? 0;
  const interval = mode === "weekly" ? WEEK_MS : DAY_MS;
  if (Date.now() - lastCheck < interval) {
    return { checkLatest: false, forceUpdate: false };
  }

  void context.globalState.update(UPDATE_CHECK_KEY, Date.now());
  return { checkLatest: true, forceUpdate: false };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel("gsclsp");
  context.subscriptions.push(outputChannel);

  let resolved;
  try {
    const updateOptions = getUpdateOptions(context, false);
    resolved = await resolveServerPath(context, outputChannel, updateOptions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`Failed to resolve server: ${message}`);
    void vscode.window.showErrorMessage(
      "Failed to set up gsclsp. You can set gsclsp.path manually or download from GitHub Releases."
    );
    return;
  }

  const serverEnv = resolved.pathPrefix
    ? {
        ...process.env,
        PATH: `${resolved.pathPrefix}${path.delimiter}${process.env.PATH ?? ""}`
      }
    : process.env;

  const serverOptions: ServerOptions = {
    command: resolved.serverPath,
    args: [],
    options: {
      env: serverEnv
    }
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "gsc" }],
    outputChannel
  };

  const client = new LanguageClient(
    "gsclsp",
    "GSC Language Server",
    serverOptions,
    clientOptions
  );

  context.subscriptions.push(client);
  context.subscriptions.push(
    vscode.commands.registerCommand("gsclsp.updateBinaries", async () => {
      const config = vscode.workspace.getConfiguration("gsclsp");
      const configuredPath = config.get<string>("path");
      if (configuredPath && configuredPath.trim().length > 0) {
        outputChannel.appendLine(
          `Cannot update binaries because gsclsp.path is set: ${configuredPath}`
        );
        void vscode.window.showInformationMessage(
          "gsclsp.path is set; auto-update is disabled."
        );
        return;
      }

      try {
        const updateOptions = getUpdateOptions(context, true);
        await resolveServerPath(context, outputChannel, updateOptions);
        void vscode.window.showInformationMessage(
          "gsclsp binaries updated. Reload the window to use the new version."
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outputChannel.appendLine(`Failed to update binaries: ${message}`);
        void vscode.window.showErrorMessage("Failed to update gsclsp binaries.");
      }
    })
  );
  await client.start();
  await client.setTrace(getTraceSetting());
}

export async function deactivate(): Promise<void> {
  return;
}
