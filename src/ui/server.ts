import { appResource } from "../sfx/RuntimePaths.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { SfxService } from "../sfx/SfxService.js";
import { handleSfxRequest } from "./sfx-routes.js";
import { normalizeUiPath } from "./UiPath.js";

const PORT = Number(process.env.PORT ?? 4317);
const PUBLIC_DIR = appResource("src", "ui", "public");
const sfxService = new SfxService(path.resolve(process.env.SPIELKISTE_SFX_ROOT || ".output/sfx"));

const folderPickers = new Map<
  string,
  {
    id: string;
    status: "running" | "success" | "cancelled" | "failed";
    startedAt: string;
    path?: string;
    error?: string;
    resultPath: string;
    helper?: ReturnType<typeof spawn>;
  }
>();

const server = http.createServer(async (req, res) => {
  try {
    const host=req.headers.host||'';
    if(!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)||req.headers.origin&&req.headers.origin!==`http://${host}`||req.headers['sec-fetch-site']==='cross-site')return sendJson(res,{error:'仅允许本机同源访问'},403);
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
      res.writeHead(302, {location: `/sfx${url.search || "?new=1"}`, "cache-control":"no-store"});
      res.end();
      return;
    }
    const normalizedPath = normalizeUiPath(url.pathname);
    if (normalizedPath !== url.pathname) {
      url.pathname = normalizedPath;
      res.writeHead(302, { location: `${url.pathname}${url.search}`, "cache-control": "no-store" });
      res.end();
      return;
    }
    if (await handleSfxRequest(req, res, url, sfxService)) return;
    if (req.method === "POST" && url.pathname === "/api/upload-session") {
      await readJsonBody(req);
      const sessionId = randomUUID();
      const root = path.resolve(".output", "sfx", "imports", sessionId);
      await fs.mkdir(path.join(root,"videos"), {recursive:true});
      return sendJson(res, {sessionId,folders:{root}});
    }
    if (req.method === "POST" && url.pathname === "/api/upload") {
      const id = url.searchParams.get("sessionId") || "";
      const name = decodeURIComponent(String(req.headers["x-file-name"] || ""));
      if (url.searchParams.get("kind") !== "videos" || !/^[0-9a-f-]{36}$/.test(id) || !name || /[<>:"|?*\\/\x00-\x1F]/.test(name) || /[. ]$/.test(name)) {
        return sendJson(res,{error:"视频文件名或导入会话无效。"},400);
      }
      const output = path.resolve(".output", "sfx", "imports", id, "videos", name);
      const body = await readBinaryBody(req);
      await fs.writeFile(output,body);
      return sendJson(res,{fileName:name,path:output,sizeBytes:body.length},201);
    }
    if (req.method === "POST" && url.pathname === "/api/pick-folder") {
      const body = (await readJsonBody(req)) as { initialPath?: string; description?: string; ownerToken?: string };
      return sendJson(res, await startFolderPicker(body), 202);
    }
    if (req.method === "GET" && url.pathname.startsWith("/api/pick-folder/")) {
      return sendJson(res, await getFolderPicker(url.pathname.split("/").pop() ?? ""));
    }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, { ok: true, app: "Spielkiste", pid: process.pid, port: (server.address() as import("node:net").AddressInfo).port, webEntry: process.env.SPIELKISTE_WEB_ENTRY === "1" });
    }
    return serveStatic(req, res, url.pathname);
  } catch (error) {
    return sendJson(res, { error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

export const serverReady = new Promise<number>((resolve, reject) => {
server.once("error", reject);
server.listen(PORT, "127.0.0.1", () => {
  const actualPort=(server.address() as import("node:net").AddressInfo).port;
  console.log(`Spielkiste：http://localhost:${actualPort}/sfx`);
  resolve(actualPort);
});
});
export { server };

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  const relativePath = pathname === "/sfx" || pathname === "/sfx/" ? "sfx.html" : pathname === "/sfx/compare" || pathname === "/sfx/compare/" ? "sfx-compare.html" : pathname.replace(/^\/+/, "");
  const filePath = path.normalize(path.join(PUBLIC_DIR, relativePath));
  if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    const content = await fs.readFile(filePath);
    res.writeHead(200, {
      "content-type": contentType(filePath),
      "cache-control": "no-store, max-age=0"
    });
    res.end(content);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function readBinaryBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sendJson(res: http.ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".ico")) return "image/x-icon";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  return "application/octet-stream";
}

async function startFolderPicker(input: { initialPath?: string; description?: string; ownerToken?: string }) {
  if (process.platform !== "win32") {
    throw new Error("当前文件夹选择器只支持 Windows；请手动填写路径。");
  }
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const pickerDir = path.join(process.cwd(), ".output", "folder-pickers");
  await fs.mkdir(pickerDir, { recursive: true });
  const resultPath = path.join(pickerDir, `${id}.json`);
  const requestPath = path.join(pickerDir, `${id}.request.json`);
  const initialPath = typeof input.initialPath === 'string' ? input.initialPath.trim().replace(/^"|"$/g,'') : '';
  const description = typeof input.description === 'string' ? input.description.slice(0,200) : '选择文件夹';
  const ownerToken=typeof input.ownerToken==='string'&&/^spielkiste-folder-[a-z0-9-]{16,80}$/.test(input.ownerToken)?input.ownerToken:'';
  await fs.writeFile(requestPath,JSON.stringify({initialPath,description,resultPath,ownerToken}),"utf8");
  const picker: NonNullable<ReturnType<typeof folderPickers.get>> = {
    id,
    status: "running" as const,
    startedAt: new Date().toISOString(),
    resultPath
  };
  folderPickers.set(id, picker);
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", appResource('scripts','pick-folder.ps1'), "-RequestPath", requestPath],
    {
      // Hide only the console launcher so it cannot steal focus from the
      // browser. pick-folder.ps1 explicitly starts the separate GUI helper
      // with WindowStyle Normal; the helper restores its actual shell dialog.
      windowsHide: true,
      stdio: "ignore"
    }
  );
  picker.helper=child;
  child.once('error',error=>{picker.status='failed';picker.error=`系统文件夹窗口启动失败：${error.message}`;});
  child.once('exit',(code,signal)=>{
    if(picker.status==='running'){picker.status='failed';picker.error=`系统文件夹窗口已退出（${code ?? signal}），未返回选择结果。`;}
  });
  child.unref();
  return {
    id,
    status: "running",
    message: "已打开 Windows 文件夹选择窗口。如果没看到，请检查任务栏或切换窗口。"
  };
}

async function getFolderPicker(id: string) {
  const picker = folderPickers.get(id);
  if (!picker) return { id, status: "failed", error: "未找到文件夹选择任务。" };
  const elapsedMs = Date.now() - new Date(picker.startedAt).getTime();
  try {
    const result=JSON.parse((await fs.readFile(picker.resultPath, "utf8")).replace(/^\uFEFF/, ""));
    if(result.status==='success'&&typeof result.path==='string'&&result.path){picker.status='success';picker.path=result.path;delete picker.error;}
    else if(result.status==='cancelled'){picker.status='cancelled';delete picker.error;}
    else if(result.status==='failed'){picker.status='failed';picker.error=result.error||'系统文件夹选择失败。';}
  } catch {
    if (picker.status==='running'&&elapsedMs > 120000) {
      picker.helper?.kill();
      picker.status = "failed";
      picker.error = "文件夹选择超时；请直接把路径粘贴到输入框。";
    }
  }
  const {helper,resultPath,...snapshot}=picker;
  return snapshot;
}

