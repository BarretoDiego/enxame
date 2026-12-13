// Gera as capturas de tela de docs/screenshots/ com dados fictícios.
//
//   PLAYWRIGHT_CORE=/caminho/para/node_modules/playwright-core \
//   CHROMIUM_PATH=/caminho/para/Chromium  node scripts/capture-docs.mjs [nome ...]
//
// Sobe `scripts/docs-demo` (controlador real + seed fictício em diretório temporário,
// porta livre, sem rede externa) e captura a PWA. Desktop 1440x900 @2x; celular 390x844 @3x; tema escuro.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "docs", "screenshots");
mkdirSync(out, { recursive: true });
const only = process.argv.slice(2);

const pw = await import(process.env.PLAYWRIGHT_CORE ? pathToFileURL(join(process.env.PLAYWRIGHT_CORE, "index.js")).href : "playwright-core");
const chromium = pw.chromium ?? pw.default.chromium;

const tmp = mkdtempSync(join(tmpdir(), "enxame-docs-"));
const bin = join(tmp, "docs-demo");
execFileSync("go", ["build", "-o", bin, "./scripts/docs-demo"], { cwd: root, stdio: "inherit" });
const demo = spawn(bin, ["-data", join(tmp, "state"), "-port", "0"], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
const { port, token } = await new Promise((resolve, reject) => {
  let buf = "";
  demo.stdout.on("data", (d) => {
    buf += d;
    const line = buf.split("\n").find((l) => l.startsWith("{"));
    if (line) resolve(JSON.parse(line));
  });
  demo.on("exit", (c) => reject(new Error("docs-demo terminou com código " + c)));
});

// O nome do host aparece na interface; resolvemos um nome fictício para o loopback.
const HOST = "demo-homelab.example-tailnet.ts.net";
const base = `http://${HOST}:${port}`;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--hide-scrollbars", `--host-resolver-rules=MAP ${HOST} 127.0.0.1`],
});

async function shot(name, { mobile = false, prepare }) {
  if (only.length && !only.includes(name)) return;
  const ctx = await browser.newContext({
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: mobile ? 3 : 2,
    isMobile: mobile,
    hasTouch: mobile,
    colorScheme: "dark",
    locale: "pt-BR",
    timezoneId: "America/Sao_Paulo",
  });
  await ctx.addInitScript(
    ([b, t]) => localStorage.setItem("enxame.session.v1", JSON.stringify({ baseUrl: b, token: t, mode: "paired" })),
    [base, token],
  );
  const page = await ctx.newPage();
  await page.goto(base + "/");
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);
  if (prepare) await prepare(page);
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(out, name + ".png") });
  await ctx.close();
  console.log("ok", name);
}

const nav = (label) => async (page) => {
  await page.locator(".sidebar .nav-item", { hasText: label }).click();
  await page.waitForTimeout(900);
};

try {
  await shot("downloads-desktop", {});
  await shot("download-detalhe-desktop", {
    prepare: async (page) => {
      await page.locator('[data-job-id="j01"]').first().click();
      await page.waitForTimeout(900);
    },
  });
  await shot("novo-download-desktop", {
    prepare: async (page) => {
      await page.getByRole("button", { name: /Novo download/ }).first().click();
      await page.waitForTimeout(500);
      await page.locator(".grabber-input textarea, .grabber-input input").first().fill(
        "magnet:?xt=urn:btih:f60718293a4b5c6d7e8f90123456789012345678&dn=Tears+of+Steel+1080p+CC-BY\nmagnet:?xt=urn:btih:0718293a4b5c6d7e8f9012345678901234567890&dn=archlinux-2026.01.01-x86_64.iso",
      );
      await page.waitForTimeout(1800);
    },
  });
  await shot("nos-desktop", { prepare: nav("Nós da malha") });
  await shot("regras-desktop", { prepare: nav("Regras") });
  await shot("ajustes-desktop", { prepare: nav("Ajustes") });
  await shot("downloads-mobile", { mobile: true });
  await shot("nos-mobile", {
    mobile: true,
    prepare: async (page) => {
      await page.locator(".dock .dock-item", { hasText: "Nós" }).click();
      await page.waitForTimeout(900);
    },
  });
} finally {
  await browser.close();
  demo.kill("SIGTERM");
  setTimeout(() => rmSync(tmp, { recursive: true, force: true }), 500);
}
