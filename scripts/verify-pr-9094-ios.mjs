#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

const repoRoot = path.resolve(import.meta.dirname, "..");
const udid = requiredEnv("SIM_UDID");
const serverId = requiredEnv("PASEO_SERVER_ID");
const workspaceId = requiredEnv("PASEO_WORKSPACE_ID");
const metroPort = process.env.METRO_PORT || "8081";
const artifactsDir = path.resolve(process.env.ARTIFACTS_DIR || path.join(repoRoot, "artifacts"));
const phase = process.env.VERIFY_PHASE || "pr-9094";
const stateDir = process.env.AGENT_DEVICE_STATE_DIR || path.join(repoRoot, ".dev/agent-device-e2e");
const session = `svg-verify-${phase}`;

fs.mkdirSync(artifactsDir, { recursive: true });

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required env: ${name}`);
  return v;
}

function log(msg) {
  console.log(`[verify:${phase}] ${new Date().toISOString()} ${msg}`);
}

function ad(args, { allowFail = false, timeout = 90_000 } = {}) {
  const res = spawnSync("agent-device", args, {
    cwd: repoRoot,
    env: { ...process.env, AGENT_DEVICE_STATE_DIR: stateDir },
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 && !allowFail) {
    throw new Error(
      `agent-device ${args.join(" ")} failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }
  return res;
}

function simScreenshot(name) {
  const out = path.join(artifactsDir, `${phase}-${name}.png`);
  execFileSync("xcrun", ["simctl", "io", udid, "screenshot", out], { stdio: "inherit" });
  log(`Saved screenshot: ${path.basename(out)}`);
  return out;
}

function takeSnapshot(name) {
  const res = ad(["snapshot", "--raw", "--json", "--session", session], { allowFail: true });
  if (res.status !== 0) {
    log(`Snapshot ${name} failed: ${res.stderr?.trim()}`);
    return null;
  }
  const outPath = path.join(artifactsDir, `${phase}-${name}.json`);
  fs.writeFileSync(outPath, res.stdout, "utf8");
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function nodes(snap) {
  return snap?.data?.nodes ?? [];
}

function findById(snap, id) {
  return nodes(snap).find((n) => n.identifier === id && n.rect);
}

function findByText(snap, text) {
  return nodes(snap).find(
    (n) =>
      n.rect &&
      (n.label === text ||
        n.text === text ||
        n.value === text ||
        (typeof n.label === "string" && n.label.includes(text)) ||
        (typeof n.text === "string" && n.text.includes(text))),
  );
}

function pressNode(node, desc) {
  const x = Math.round(node.rect.x + node.rect.width / 2);
  const y = Math.round(node.rect.y + node.rect.height / 2);
  log(`Pressing ${desc} at (${x}, ${y})`);
  ad(["press", String(x), String(y), "--session", session]);
}

function isExpoDevMenuOpen(snap) {
  return nodes(snap).some(
    (n) =>
      (typeof n.label === "string" && n.label.startsWith("Runtime version:")) ||
      n.label === "Source code explorer" ||
      n.label === "Toggle performance monitor",
  );
}

function dismissTransientModals(snap) {
  if (isExpoDevMenuOpen(snap)) {
    const closeBtn = nodes(snap).find(
      (n) => n.rect && n.type === "Button" && (n.identifier === "xmark" || n.label === "Close"),
    );
    if (closeBtn) {
      log("Dismissing Expo Dev Menu sheet via Close/xmark button");
      pressNode(closeBtn, "expo-dev-menu:Close");
      return true;
    }
  }
  const candidates = ["Open", "Continue", "Got it", "Allow", "Allow While Using App"];
  for (const label of candidates) {
    const btn = nodes(snap).find(
      (n) => n.rect && n.type === "Button" && (n.label === label || n.text === label),
    );
    if (btn) {
      log(`Dismissing modal button "${label}"`);
      pressNode(btn, `modal:${label}`);
      return true;
    }
  }
  return false;
}

async function waitForNode(desc, predicate, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    lastSnap = takeSnapshot(`wait-${desc}-latest`);
    if (lastSnap) {
      const hit = predicate(lastSnap);
      if (hit) return { snap: lastSnap, hit };
      if (dismissTransientModals(lastSnap)) {
        await sleep(1000);
        continue;
      }
    }
    if (attempt % 10 === 0) {
      simScreenshot(`wait-${desc}-attempt-${attempt}`);
    }
    await sleep(1000);
  }
  simScreenshot(`timeout-${desc}`);
  throw new Error(`Timed out waiting for ${desc} after ${timeoutMs}ms`);
}

function openWorkspaceDeepLink() {
  const url = `paseo://h/${serverId}/workspace/${workspaceId}`;
  log(`Opening workspace deep link: ${url}`);
  execFileSync("xcrun", ["simctl", "openurl", udid, url], { stdio: "inherit" });
}

async function ensureOnWorkspace() {
  log("Opening app session via agent-device...");
  ad(
    ["open", "sh.paseo.debug", "--platform", "ios", "--udid", udid, "--session", session],
    { allowFail: true },
  );
  await sleep(2000);

  const metroDevUrl = `paseo://expo-development-client/?url=${encodeURIComponent(`http://127.0.0.1:${metroPort}`)}`;
  log(`Opening Expo dev client URL: ${metroDevUrl}`);
  execFileSync("xcrun", ["simctl", "openurl", udid, metroDevUrl], { stdio: "inherit" });
  await sleep(2000);
  const firstSnap = takeSnapshot("00-initial");
  simScreenshot("00-initial");
  if (firstSnap) dismissTransientModals(firstSnap);

  const isDevLauncherOrAlert = (snap) =>
    nodes(snap).some(
      (n) =>
        n.label === "DEVELOPMENT SERVERS" ||
        n.label === "Enter URL manually" ||
        n.label === "Development Build" ||
        (typeof n.label === "string" && n.label.startsWith("Bundling")) ||
        (typeof n.label === "string" && n.label.includes("Open in")) ||
        (n.type === "Button" && n.label === "Open"),
    );

  // Wait for Expo Dev Launcher to finish booting the Paseo JS app.
  await waitForNode(
    "js-bundle-loaded",
    (snap) => {
      if (isDevLauncherOrAlert(snap) || isExpoDevMenuOpen(snap)) return null;
      // Must see actual Paseo UI (e.g., menu-button, workspace header, or home screen)
      return (
        findById(snap, "menu-button") ||
        findById(snap, "workspace-explorer-toggle") ||
        findById(snap, "workspace-header-menu-trigger") ||
        findByText(snap, "Add a project")
      );
    },
    180_000,
  );
  simScreenshot("00b-bundle-loaded");
  takeSnapshot("00b-bundle-loaded");

  // Check if we are already on the workspace, otherwise open workspace deep link
  const loadedSnap = takeSnapshot("00c-check-workspace");
  if (
    !findById(loadedSnap, "workspace-explorer-toggle") &&
    !findById(loadedSnap, "workspace-header-menu-trigger")
  ) {
    openWorkspaceDeepLink();
    await sleep(3000);
  }

  let clickedWsRow = false;
  let deepLinkRetries = 0;
  await waitForNode(
    "workspace-ready",
    (snap) => {
      if (isDevLauncherOrAlert(snap) || isExpoDevMenuOpen(snap)) return null;
      const ready = findById(snap, "workspace-explorer-toggle") || findById(snap, "workspace-header-menu-trigger");
      if (ready) return ready;
      const wsRow = findByText(snap, "paseo-svg-workspace");
      if (wsRow && !clickedWsRow) {
        clickedWsRow = true;
        pressNode(wsRow, "workspace-row:paseo-svg-workspace");
      } else if (findByText(snap, "Add a project") && deepLinkRetries < 3) {
        deepLinkRetries += 1;
        log(`Still on home screen; retrying workspace deep link (${deepLinkRetries}/3)`);
        openWorkspaceDeepLink();
      }
      return null;
    },
    120_000,
  );
  simScreenshot("01-workspace-ready");

  // Expo Dev Client's floating Tools gear button can sit directly on top of the
  // top-right workspace-explorer-toggle button. Drag it down to the bottom corner.
  const readySnap = takeSnapshot("01-workspace-ready");
  const gear = findById(readySnap, "gearshape.fill");
  if (gear && gear.rect && gear.rect.y < 250) {
    const gx = Math.round(gear.rect.x + gear.rect.width / 2);
    const gy = Math.round(gear.rect.y + gear.rect.height / 2);
    log(`Moving floating Expo Tools button from (${gx}, ${gy}) to (${gx}, 750)`);
    ad(["swipe", String(gx), String(gy), String(gx), "750", "--session", session], { allowFail: true });
    await sleep(1000);
    // If swipe triggered the Dev Menu sheet instead of dragging, dismiss it
    const afterGear = takeSnapshot("01b-after-gear-move");
    if (afterGear && isExpoDevMenuOpen(afterGear)) {
      dismissTransientModals(afterGear);
      await sleep(1000);
    }
    simScreenshot("01b-after-gear-move");
  }
}

async function openFileFromExplorer(filename, tag) {
  log(`Opening file from explorer: ${filename}`);
  // Open explorer if Files tab or file row is not already visible
  let snap = takeSnapshot(`before-open-${tag}`);
  if (!findByText(snap, filename)) {
    const tabFiles = findById(snap, "workspace-tab-files");
    if (tabFiles) {
      pressNode(tabFiles, "workspace-tab-files");
      await sleep(1000);
      snap = takeSnapshot(`after-tab-files-${tag}`);
    }
  }
  if (!findByText(snap, filename)) {
    const toggle = findById(snap, "workspace-explorer-toggle");
    if (toggle) {
      // Press using semantic id selector first, falling back to uncovered top edge
      const pressById = ad(["press", 'id="workspace-explorer-toggle"', "--session", session], {
        allowFail: true,
      });
      if (pressById.status !== 0) {
        const tx = Math.round(toggle.rect.x + toggle.rect.width / 2);
        const ty = Math.round(toggle.rect.y + 8);
        log(`Pressing workspace-explorer-toggle top edge at (${tx}, ${ty})`);
        ad(["press", String(tx), String(ty), "--session", session]);
      }
      const res = await waitForNode(
        `files-tab-${tag}`,
        (s) => findById(s, "workspace-tab-files") || findByText(s, filename),
        20_000,
      );
      if (!findByText(res.snap, filename)) {
        const tf = findById(res.snap, "workspace-tab-files");
        if (tf) pressNode(tf, "workspace-tab-files");
      }
    }
  }
  const { hit: row } = await waitForNode(`file-row-${tag}`, (s) => findByText(s, filename), 25_000);
  simScreenshot(`explorer-${tag}`);
  pressNode(row, `file:${filename}`);
  await sleep(1500);
}

async function closePreviewSheet(tag) {
  const snap = takeSnapshot(`before-close-${tag}`);
  if (!snap) return;
  const closeBtn = nodes(snap).find(
    (n) => n.rect && n.type === "Button" && n.label === "Close" && n.rect.y < 200,
  );
  if (closeBtn) {
    pressNode(closeBtn, `preview-close:${tag}`);
    await waitForNode(
      `sheet-closed-${tag}`,
      (s) => (!findById(s, "image-file-preview") ? s : null),
      15_000,
    );
  }
}

function runOfficialAdTest(caseName) {
  log(`Running official native-svg-preview.ios.ad for ${caseName}...`);
  // Do NOT call `agent-device close --session` before this: closing a session terminates the app
  // and loses the open file preview sheet that native-svg-preview.ios.ad expects to be open.
  const adArtifacts = path.join(artifactsDir, `ad-${phase}-${caseName}`);
  fs.mkdirSync(adArtifacts, { recursive: true });
  const res = ad(
    [
      "test",
      "packages/app/e2e/mobile/agent-device/native-svg-preview.ios.ad",
      "--metro-port",
      metroPort,
      "--timeout",
      "60000",
      "--artifacts-dir",
      adArtifacts,
    ],
    { allowFail: true, timeout: 90_000 },
  );
  fs.writeFileSync(
    path.join(adArtifacts, "runner.log"),
    `EXIT: ${res.status}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}\n`,
    "utf8",
  );
  log(`native-svg-preview.ios.ad (${caseName}) exit=${res.status}`);
  return res;
}

async function verifyWorkingFile(filename, tag, { closeAfter = true, runAd = false } = {}) {
  await openFileFromExplorer(filename, tag);
  await waitForNode(`canvas-${tag}`, (s) => findById(s, "image-file-preview-canvas"), 20_000);
  await waitForNode(
    `zoom-in-${tag}`,
    (s) => nodes(s).find((n) => n.rect && n.type === "Button" && n.label === "Zoom in"),
    15_000,
  );
  await sleep(1000);
  simScreenshot(`${tag}-initial`);
  const initSnap = takeSnapshot(`${tag}-initial`);
  const imgNode = findById(initSnap, "image-file-preview-image");
  const initReset = nodes(initSnap).find((n) => n.type === "Button" && n.label === "Reset view");
  log(
    `${tag} initial: imageRect=${JSON.stringify(imgNode?.rect ?? null)}, ResetView.enabled=${initReset?.enabled}`,
  );
  if (!imgNode || !imgNode.rect || imgNode.rect.width <= 0 || imgNode.rect.height <= 0) {
    throw new Error(`${tag}: image-file-preview-image missing or zero-sized`);
  }

  // Zoom in -> assert Reset view becomes enabled -> Reset view -> assert Reset view becomes disabled
  const zoomBtn = nodes(initSnap).find((n) => n.rect && n.type === "Button" && n.label === "Zoom in");
  if (!zoomBtn) throw new Error(`${tag}: Zoom in button not found`);
  pressNode(zoomBtn, "Zoom in");
  const { snap: postZoomSnap } = await waitForNode(
    `reset-enabled-${tag}`,
    (s) =>
      nodes(s).find((n) => n.rect && n.type === "Button" && n.label === "Reset view" && n.enabled === true),
    10_000,
  );
  await sleep(500);
  simScreenshot(`${tag}-zoomed`);

  const resetBtn = nodes(postZoomSnap).find((n) => n.rect && n.type === "Button" && n.label === "Reset view");
  pressNode(resetBtn, "Reset view");
  await waitForNode(
    `reset-disabled-${tag}`,
    (s) =>
      nodes(s).find((n) => n.rect && n.type === "Button" && n.label === "Reset view" && n.enabled === false),
    10_000,
  );
  await sleep(500);
  simScreenshot(`${tag}-reset`);

  if (runAd) {
    const adRes = runOfficialAdTest(tag);
    if (adRes.status !== 0) {
      throw new Error(`Official native-svg-preview.ios.ad failed for ${filename}:\n${adRes.stdout}\n${adRes.stderr}`);
    }
  } else if (closeAfter) {
    await closePreviewSheet(tag);
    await sleep(500);
  }
  log(`PASS ${tag} (${filename})`);
}

async function verifyBrokenSvgControl(filename, tag) {
  await openFileFromExplorer(filename, tag);
  await sleep(8000);
  simScreenshot(`${tag}-expected-blank`);
  const snap = takeSnapshot(`${tag}-expected-blank`);
  const hasCanvas = Boolean(findById(snap, "image-file-preview-canvas"));
  const hasZoomIn = Boolean(nodes(snap).find((n) => n.type === "Button" && n.label === "Zoom in"));
  log(`Before-fix control (${filename}): hasCanvas=${hasCanvas}, hasZoomIn=${hasZoomIn}`);
  if (hasCanvas || hasZoomIn) {
    throw new Error(
      `Expected before-fix control to show blank preview on ${filename}, but hasCanvas=${hasCanvas}, hasZoomIn=${hasZoomIn}`,
    );
  }
  await closePreviewSheet(tag);
  await sleep(500);
  log(`PASS before-fix control reproduced blank SVG preview on iOS Simulator!`);
}

async function main() {
  const summary = { phase, results: [] };
  try {
    await ensureOnWorkspace();

    if (phase === "pr-9094") {
      await verifyWorkingFile("native-preview.svg", "01-svg-explicit", { closeAfter: true });
      summary.results.push({ file: "native-preview.svg", case: "explicit-width-height", status: "PASS" });

      await verifyWorkingFile("native-preview-viewbox.svg", "02-svg-viewbox", { closeAfter: true });
      summary.results.push({ file: "native-preview-viewbox.svg", case: "viewbox-only", status: "PASS" });

      await verifyWorkingFile("icon.png", "03-png-raster", { closeAfter: true });
      summary.results.push({ file: "icon.png", case: "raster-regression", status: "PASS" });

      // Reopen native-preview.svg (cached file preview) and also execute official native-svg-preview.ios.ad
      await verifyWorkingFile("native-preview.svg", "04-svg-reopened-cached", { closeAfter: false, runAd: true });
      summary.results.push({
        file: "native-preview.svg",
        case: "reopened-cached-and-official-ios-ad",
        status: "PASS",
      });
    } else if (phase === "before-fix") {
      await verifyBrokenSvgControl("native-preview.svg", "01-svg-before-fix");
      summary.results.push({ file: "native-preview.svg", case: "reproduces-blank-before-fix", status: "PASS" });

      // Confirm raster PNG still works before the fix
      await verifyWorkingFile("icon.png", "02-png-before-fix", { closeAfter: false, runAd: true });
      summary.results.push({ file: "icon.png", case: "raster-works-before-fix", status: "PASS" });
    } else {
      throw new Error(`Unknown VERIFY_PHASE: ${phase}`);
    }
  } finally {
    ad(["close", "--session", session], { allowFail: true });
    fs.writeFileSync(path.join(artifactsDir, `summary-${phase}.json`), JSON.stringify(summary, null, 2));
  }
  log(`ALL CHECKS PASSED for phase=${phase}`);
}

main().catch((err) => {
  console.error(err);
  try {
    simScreenshot("fatal-error");
    takeSnapshot("fatal-error");
  } catch {}
  process.exit(1);
});
