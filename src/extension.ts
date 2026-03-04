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

type AssetInfo = {
  assetName: string;
  destinationName: string;
  platform: string;
  arch: string;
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

function download(url: string, destination: string): Promise<void> {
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
          download(response.headers.location, destination).then(resolve).catch(reject);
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
          fileStream.close(async () => {
            try {
              await fs.promises.rename(tempPath, destination);
              resolve();
            } catch (error) {
              reject(error);
            }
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

async function downloadAsset(
  repo: string,
  assetName: string,
  destination: string,
  title: string
): Promise<void> {
  const url = `https://github.com/${repo}/releases/latest/download/${assetName}`;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title
    },
    async () => {
      await download(url, destination);
    }
  );
}

async function ensureBinary(
  repo: string,
  baseName: "gsclsp" | "gscp",
  storageDir: string,
  outputChannel: vscode.OutputChannel
): Promise<string> {
  const asset = resolveAssetName(baseName);
  if (!asset) {
    throw new Error(`Unsupported platform or architecture: ${process.platform} ${process.arch}`);
  }

  const destination = path.join(storageDir, asset.destinationName);
  if (await fileExists(destination)) {
    return destination;
  }

  const legacyPath = path.join(storageDir, asset.assetName);
  if (process.platform === "win32" && (await fileExists(legacyPath))) {
    await fs.promises.rename(legacyPath, destination);
    return destination;
  }

  await fs.promises.mkdir(storageDir, { recursive: true });
  outputChannel.appendLine(`Downloading ${baseName} (${asset.assetName})...`);
  await downloadAsset(repo, asset.assetName, destination, `Downloading ${baseName}...`);
  await ensureExecutable(destination);
  outputChannel.appendLine(`${baseName} downloaded to ${destination}`);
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
  outputChannel: vscode.OutputChannel
): Promise<{ serverPath: string; pathPrefix?: string }> {
  const config = vscode.workspace.getConfiguration("gsclsp");
  const configuredPath = config.get<string>("path");
  if (configuredPath && configuredPath.trim().length > 0) {
    outputChannel.appendLine(`Using gsclsp from setting: ${configuredPath}`);
    return { serverPath: configuredPath, pathPrefix: path.dirname(configuredPath) };
  }

  const storageDir = context.globalStorageUri.fsPath;
  const serverPath = await ensureBinary(GSCLSP_REPO, "gsclsp", storageDir, outputChannel);
  await ensureBinary(GSCP_REPO, "gscp", storageDir, outputChannel);
  return { serverPath, pathPrefix: storageDir };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel("gsclsp");
  context.subscriptions.push(outputChannel);

  let resolved;
  try {
    resolved = await resolveServerPath(context, outputChannel);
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
  await client.start();
  await client.setTrace(getTraceSetting());
}

export async function deactivate(): Promise<void> {
  return;
}
