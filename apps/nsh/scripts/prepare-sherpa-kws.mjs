import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const version = "v2.0.3";
export const onnxruntimeVersion = "1.28.2";
export const cache = join(homedir(), ".cache/super-looi/sherpa-onnx", `${version}-ort-${onnxruntimeVersion}`);
const root = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const ortRoot = "https://github.com/csukuangfj/onnxruntime-libs/releases/download";
const artifacts = {
  model: {
    url: `${root}/kws-models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20.tar.bz2`,
    sha: "68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6",
    format: "tar.bz2",
    expected: "sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20/tokens.txt",
  },
  ios: {
    url: `${root}/xcframework/sherpa-onnx-${version}-ios-static.xcframework.zip`,
    sha: "36603efc0908a18a3b4b5ec1a81a15accddbe9948720bf4d931ee14506f42481",
    format: "zip",
    expected: "sherpa-onnx.xcframework/ios-arm64/SherpaOnnxC.framework/SherpaOnnxC",
  },
  iosOnnxruntime: {
    url: `${ortRoot}/v${onnxruntimeVersion}/onnxruntime-ios-static-xcframework-${onnxruntimeVersion}.xcframework.zip`,
    sha: "2c2299acbb461d26d4bac4bc85985d40e7c7177ed6072703ae0846d88b0b4599",
    format: "zip",
    expected: "onnxruntime.xcframework/ios-arm64/onnxruntime.framework/onnxruntime",
  },
  android: {
    url: `${root}/${version}/sherpa-onnx-${version}-android.tar.bz2`,
    sha: "2a30b222abae6d5cf544df4a1c27944279449c25dbb9c755097189cb45db1df0",
    format: "tar.bz2",
    expected: "jniLibs/arm64-v8a/libsherpa-onnx-c-api.so",
  },
};
function digest(path) {
  const hash = createHash("sha256");
  return new Promise((resolve, reject) => {
    const source = createReadStream(path);
    source.on("data", (bytes) => hash.update(bytes));
    source.on("error", reject);
    source.on("end", () => resolve(hash.digest("hex")));
  });
}
function elfAligned(path) {
  const data = readFileSync(path);
  const le = data[5] === 1;
  const is64 = data[4] === 2;
  if (data.toString("ascii", 1, 4) !== "ELF" || !le) throw new Error(`Invalid ELF: ${path}`);
  const offset = is64 ? Number(data.readBigUInt64LE(32)) : data.readUInt32LE(28);
  const size = data.readUInt16LE(is64 ? 54 : 42);
  const count = data.readUInt16LE(is64 ? 56 : 44);
  for (let i = 0; i < count; i++) {
    const program = offset + i * size;
    if (data.readUInt32LE(program) !== 1) continue;
    const align = is64 ? Number(data.readBigUInt64LE(program + 48)) : data.readUInt32LE(program + 28);
    if (align < 16384) throw new Error(`Android PT_LOAD is not 16 KB aligned: ${path}`);
  }
}
function isArArchive(path) {
  if (!existsSync(path)) return false;
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(8);
    const bytes = readSync(fd, header, 0, 8, 0);
    return bytes === 8 && header.toString("ascii") === "!<arch>\n";
  } finally {
    closeSync(fd);
  }
}
function ensureThinArchive(source, outputFile, arch, label) {
  if (isArArchive(outputFile)) return;
  const tempFile = `${outputFile}.tmp-${process.pid}`;
  rmSync(tempFile, { force: true });
  try {
    if (isArArchive(source)) {
      copyFileSync(source, tempFile);
    } else {
      const thin = spawnSync("xcrun", ["lipo", "-thin", arch, source, "-output", tempFile], { stdio: "inherit" });
      if (thin.error) {
        throw new Error(`Cannot prepare ${label} archive (lipo spawn failed): ${thin.error.message}`);
      }
      if (thin.status !== 0) {
        const detail = thin.signal ? `signal ${thin.signal}` : `exit code ${thin.status}`;
        throw new Error(`Cannot prepare ${label} archive (lipo -thin ${arch} failed with ${detail}): ${source}`);
      }
    }
    if (!isArArchive(tempFile)) {
      throw new Error(`Cannot prepare ${label} archive (output is not a valid ar archive): ${outputFile}`);
    }
    renameSync(tempFile, outputFile);
  } catch (error) {
    rmSync(tempFile, { force: true });
    throw error;
  }
}
export async function prepareSherpaKws(target = "all") {
  const needed =
    target === "all"
      ? ["model", "ios", "iosOnnxruntime", "android"]
      : target === "ios"
        ? ["model", "ios", "iosOnnxruntime"]
        : ["model", target];
  for (const kind of needed) {
    const { url, sha, format, expected } = artifacts[kind];
    const archive = join(cache, "downloads", `${kind}.${format}`);
    mkdirSync(join(cache, "downloads"), { recursive: true });
    if (!existsSync(archive) || await digest(archive) !== sha) {
      const response = await fetch(url);
      if (!response.ok || !response.body) throw new Error(`Cannot download sherpa-onnx ${kind}: HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
    }
    if (await digest(archive) !== sha) throw new Error(`sherpa-onnx ${kind} SHA256 mismatch`);
    const destination = join(cache, kind);
    mkdirSync(destination, { recursive: true });
    const expectedPath = join(destination, expected);
    if (!existsSync(expectedPath)) {
      const unpacked =
        format === "zip"
          ? spawnSync("unzip", ["-q", "-o", archive, "-d", destination], { stdio: "inherit" })
          : spawnSync("tar", ["-xjf", archive, "-C", destination], { stdio: "inherit" });
      if (unpacked.status !== 0) throw new Error(`Cannot unpack sherpa-onnx ${kind}`);
    }
  }
  if (needed.includes("ios")) {
    const deviceOut = join(cache, "ios/derived/arm64-device");
    mkdirSync(deviceOut, { recursive: true });
    for (const [lib, source] of [
      ["libsherpa-onnx.a", join(cache, "ios/sherpa-onnx.xcframework/ios-arm64/SherpaOnnxC.framework/SherpaOnnxC")],
      ["libonnxruntime.a", join(cache, "iosOnnxruntime/onnxruntime.xcframework/ios-arm64/onnxruntime.framework/onnxruntime")],
    ]) {
      ensureThinArchive(source, join(deviceOut, lib), "arm64", "arm64 iOS device");
    }
    for (const arch of ["arm64", "x86_64"]) {
      const output = join(cache, "ios/derived", `${arch}-sim`);
      mkdirSync(output, { recursive: true });
      for (const [lib, source] of [
        ["libsherpa-onnx.a", join(cache, "ios/sherpa-onnx.xcframework/ios-arm64_x86_64-simulator/SherpaOnnxC.framework/SherpaOnnxC")],
        ["libonnxruntime.a", join(cache, "iosOnnxruntime/onnxruntime.xcframework/ios-arm64_x86_64-simulator/onnxruntime.framework/onnxruntime")],
      ]) {
        ensureThinArchive(source, join(output, lib), arch, `${arch} iOS simulator`);
      }
    }
  }
  if (needed.includes("android")) for (const abi of ["arm64-v8a", "armeabi-v7a", "x86_64"])
    for (const lib of ["libsherpa-onnx-c-api.so", "libonnxruntime.so"])
      elfAligned(join(cache, "android/jniLibs", abi, lib));
  return cache;
}
if (process.argv[1] === import.meta.filename)
  await prepareSherpaKws(process.argv[2] || "all");
