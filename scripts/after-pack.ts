import { type AfterPackContext, Arch } from "electron-builder";
import { join } from "path";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { rm } from "node:fs/promises";

let hasWarnedCleanupOnce = false;
const printCleanupWarningOnce = () => {
  if (!hasWarnedCleanupOnce) {
    hasWarnedCleanupOnce = true;
    console.warn(
      `[AfterPack] 部分文件清理失败。这不会影响 App 构建和运行，但可能导致包体积略大于预期。`,
    );
  }
};

const tryRm = async (path: string, options?: object): Promise<void> => {
  try {
    await rm(path, options);
  } catch (error: any) {
    printCleanupWarningOnce();
    console.warn(`[AfterPack] 清理失败 "${path}": ${error.message}`);
  }
};

const afterPack = async (context: AfterPackContext): Promise<void> => {
  const resourceDir = join(
    context.appOutDir,
    context.packager.platform.name === "mac"
      ? `${context.packager.appInfo.productFilename}.app/Contents/Resources`
      : "resources",
  );

  await Promise.all([
    trimBetterSqlite3(resourceDir, context),
    trimFontListLibs(resourceDir, context),
  ]);

  if (context.electronPlatformName === "darwin") {
    adHocSignMacApp(context);
  }
};

/**
 * Ad-hoc 签名 mac 应用（identity: null 时 electron-builder 完全不签名，
 * 产物缺失 CodeResources 会被 macOS 拒绝启动）。
 * 注意：不能用 --deep 签主 app（会抹掉 entitlements），必须先逐个签嵌套二进制，
 * 最后再带 entitlements 签主 bundle。
 */
const adHocSignMacApp = (context: AfterPackContext) => {
  const productFilename = context.packager.appInfo.productFilename;
  const appPath = join(context.appOutDir, `${productFilename}.app`);
  const frameworksDir = join(appPath, "Contents", "Frameworks");
  const entitlementsPath = join(process.cwd(), "public", "entitlements.mac.plist");
  const entitlementsArgs = ["--entitlements", entitlementsPath];

  // macOS 26 (Tahoe) 上 Contents/LICENSE 会带 provenance 扩展属性，
  // 导致 codesign 将其误判为未签名代码对象而拒绝签名。运行不依赖该文件，直接删除。
  // 必须用同步删除：后续 execFileSync 会阻塞事件循环，异步 rm 会在签名之后才执行。
  rmSync(join(appPath, "Contents", "LICENSE"), { force: true });

  const sign = (target: string, withEntitlements = false) => {
    console.log(`[AfterPack] codesign: ${target.replace(`${context.appOutDir}/`, "")}`);
    execFileSync(
      "codesign",
      ["--force", "--sign", "-", ...(withEntitlements ? entitlementsArgs : []), target],
      { stdio: "pipe" },
    );
  };

  // 1. Frameworks 与 Helper app（顺序：先嵌套后外层）
  if (existsSync(frameworksDir)) {
    for (const name of readdirSync(frameworksDir).sort()) {
      const full = join(frameworksDir, name);
      if (name.endsWith(".framework")) {
        // framework 内部如含子二进制，用 --deep 一次签完（framework 不需要 entitlements）
        execFileSync("codesign", ["--force", "--deep", "--sign", "-", full], { stdio: "pipe" });
        console.log(`[AfterPack] codesign: Frameworks/${name}`);
      } else if (name.endsWith(".app")) {
        // Helper app 内部可能还有嵌套二进制，先 --deep 兜底再带 entitlements 重签自身
        execFileSync("codesign", ["--force", "--deep", "--sign", "-", full], { stdio: "pipe" });
        sign(full, true);
      }
    }
  }

  // 2. app.asar.unpacked 中的原生模块（.node / .dylib）
  const signNativeModules = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        signNativeModules(full);
      } else if (entry.name.endsWith(".node") || entry.name.endsWith(".dylib")) {
        sign(full);
      }
    }
  };
  signNativeModules(join(appPath, "Contents", "Resources", "app.asar.unpacked"));

  // 3. 主 app bundle（带 entitlements，不加 --deep）
  sign(appPath, true);

  // 4. 校验
  const verify = execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], {
    stdio: "pipe",
  });
  console.log(`[AfterPack] ad-hoc 签名完成并校验通过${verify.length ? ": " + verify : ""}`);
};

const trimBetterSqlite3 = async (resourceDir: string, context: AfterPackContext) => {
  const dir = join(resourceDir, "app.asar.unpacked/node_modules/better-sqlite3/");
  const allPlatform = ["win32", "darwin", "linux", "linuxmusl"];
  const allArch = ["x64", "arm64"];
  const keepPlatform = new Set<string>([context.electronPlatformName]); // 暂时不考虑 linuxmusl
  const keepArch = new Set<string>();

  switch (context.arch) {
    case Arch.x64:
      keepArch.add("x64");
      break;
    case Arch.arm64:
      keepArch.add("arm64");
      break;
    case Arch.universal:
      keepArch.add("x64");
      keepArch.add("arm64");
      break;
    default:
      printCleanupWarningOnce();
      console.error("[AfterPack] 未知架构: " + context.arch);
      return;
  }

  const deletePromises: Promise<void>[] = [];
  for (const platform of allPlatform) {
    for (const arch of allArch) {
      if (keepPlatform.has(platform) && keepArch.has(arch)) continue;
      const fileName = `${platform}-${arch}`;
      deletePromises.push(
        tryRm(join(dir, "prebuilds", `${fileName}.node`), { force: true }),
        tryRm(join(dir, "lib", `${fileName}.js`), { force: true }),
      );
    }
  }

  await Promise.all(deletePromises);
};

const trimFontListLibs = async (resourceDir: string, context: AfterPackContext) => {
  const dir = join(resourceDir, "app.asar.unpacked/node_modules/font-list/libs/");
  const allPlatform = ["win32", "darwin", "linux"];
  const keepPlatform = new Set<string>([context.electronPlatformName]);

  const deletePromises: Promise<void>[] = [];
  for (const platform of allPlatform) {
    if (keepPlatform.has(platform)) continue;
    deletePromises.push(tryRm(join(dir, platform), { recursive: true, force: true }));
  }

  await Promise.all(deletePromises);
};

export default afterPack;
