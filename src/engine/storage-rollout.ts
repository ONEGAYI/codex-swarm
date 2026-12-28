import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { isPathWithinRoots } from "../shared/paths.js";
import { isSyntheticRolloutUserText } from "./worker-transport.js";

// Codex can report the logical JSONL path after compressing the file in place.
// Never search by name: only the two representations of this exact path qualify.
function variants(file: string) {
  const plain = file.endsWith(".jsonl.zst") ? file.slice(0, -4) : file;
  return [plain, plain + ".zst"] as const;
}

export function resolveRollout(home: string, id: string, reported: string) {
  const roots = ["sessions", "archived_sessions"].map(dir => path.join(home, dir));
  if (!reported || !path.isAbsolute(reported) ||
      !path.basename(variants(reported)[0]).endsWith("-" + id + ".jsonl") ||
      !isPathWithinRoots(path.dirname(reported), roots))
    throw Error("无法核对会话文件：" + id);

  let target;
  for (const file of variants(reported)) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || !isPathWithinRoots(file, roots))
      throw Error("会话 " + id + " 文件类型或路径异常，请检查链接与目录");
    if (target) throw Error("会话 " + id + " 同时存在原文件和压缩文件，请等待转换结束后重新预览");
    target = { file, bytes: stat.size, modified: stat.mtimeMs };
  }
  if (!target) throw Error("会话 " + id + " 找不到原文件或压缩文件，请核对会话位置后重新预览");
  return target;
}

// Only Codex may delete a thread. A missing logical path alone proves nothing.
export function assertRolloutRemoved(file: string, id: string) {
  if (variants(file).some(p => fs.lstatSync(p, { throwIfNoEntry: false })))
    throw Error("会话 " + id + " 文件仍存在，已保留登记，请重新预览");
}

async function readTemplate(file: string, bytes: number, id: string) {
  if (!file.endsWith(".zst")) return fs.promises.readFile(file, "utf8");
  if (typeof zlib.createZstdDecompress !== "function")
    throw Error("无法核验压缩模板 " + id + "，请使用支持 Zstandard 的 Node.js 后重新预览");
  const decoder = zlib.createZstdDecompress();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    await pipeline(fs.createReadStream(file), decoder, async source => {
      for await (const chunk of source) {
        length += chunk.length;
        if (length > 64 * 1024 * 1024) throw Error("模板解压后超过 64 MiB");
        chunks.push(chunk);
      }
    });
    // Node may stop at the first Zstd frame. Never approve a partially read template.
    if (decoder.bytesWritten !== bytes) throw Error("模板未完整读取");
  } catch (cause) {
    throw Error("无法完整读取压缩模板 " + id + "，请检查会话文件后重新预览", { cause });
  }
  return Buffer.concat(chunks, length).toString("utf8");
}

export async function verifyTemplate(file: string, bytes: number, id: string) {
  const text = await readTemplate(file, bytes, id);
  let marker = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      throw Error("模板 " + id + " 格式异常，请检查会话文件");
    }
    const { type, payload } = item;
    if (type === "event_msg" && payload?.type === "user_message") throw Error("模板含用户会话，禁止清理：" + id);
    if (type !== "response_item" || payload?.type !== "message") continue;
    if (
      payload.role === "user" &&
      payload.content.some(
        (c: { text?: string }) => typeof c.text !== "string" || !isSyntheticRolloutUserText(c.text)
      )
    )
      throw Error("模板含用户会话，禁止清理：" + id);
    if (
      payload.role === "developer" &&
      payload.content?.some(
        (c: { type: string; text: string }) =>
          c.type === "input_text" && c.text === "Codex Swarm worker template."
      )
    )
      marker = true;
  }
  if (!marker) throw Error("缺少 Swarm 模板标识：" + id);
}
