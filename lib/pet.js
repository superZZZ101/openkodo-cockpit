import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUTFITS = ['claude', 'gpt', 'gemini', 'deepseek', 'original'];
const OUTFIT_SET = new Set(OUTFITS);
const PET_SCRIPT = fileURLToPath(new URL('../assets/pet/pet.ps1', import.meta.url));
const OUTFIT_DIR = fileURLToPath(new URL('../assets/pet/outfits', import.meta.url));
const BUST_DIR = fileURLToPath(new URL('../assets/pet/bust', import.meta.url));
const READY_TIMEOUT_MS = 6000;
const COMMAND_TIMEOUT_MS = 2500;
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const PHASES = new Set(['dock', 'press', 'air', 'settle', 'desktop', 'return']);

function normalizeOutfit(value) {
  return typeof value === 'string' && OUTFIT_SET.has(value) ? value : 'deepseek';
}

function shortText(value, max = 120) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizePoint(value) {
  if (!value || typeof value !== 'object') return null;
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  if (x === null || y === null) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

function normalizeRect(value) {
  if (!value || typeof value !== 'object') return null;
  const x = finiteNumber(value.x);
  const y = finiteNumber(value.y);
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function normalizePhase(value) {
  return typeof value === 'string' && PHASES.has(value) ? value : null;
}

function writeJsonAtomic(file, value) {
  const text = JSON.stringify(value, null, 2);
  const temp = file + '.tmp';
  try {
    fs.writeFileSync(temp, text, 'utf8');
    fs.renameSync(temp, file);
  } catch {
    try {
      fs.writeFileSync(file, text, 'utf8');
    } catch {
      // The pet state is a best-effort cache; its next poll retries.
    }
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Ignore stale temporary files.
    }
  }
}

/**
 * Owns the optional Windows desktop-pet process and its best-effort state
 * files. DSH's plugin Host is a Node child process and cannot create an
 * Electron BrowserWindow, so a small WPF process provides the transparent
 * native window. It is started in the background and kept hidden in its dock
 * phase: dragging from the composer hands the pointer to the already-created
 * window instead of launching a program on release.
 *
 * Interaction state follows the reference Antigravity Community Kit pet:
 * dock -> press -> air -> settle -> desktop, with return -> dock when the pet
 * is dragged back to, or recalled into, the composer.
 */
export function createPetService(ctx, config = {}) {
  const enabled = config.petEnabled !== false;
  const supported = process.platform === 'win32' && enabled;
  const height = Number.isFinite(Number(config.petHeight))
    ? Math.min(560, Math.max(100, Number(config.petHeight)))
    : 150;
  const instanceId = process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const stateDir = path.join(os.tmpdir(), 'openkodo-cockpit-pet-' + instanceId);
  const statePath = path.join(stateDir, 'state.json');
  const controlPath = path.join(stateDir, 'control.json');
  const readyPath = path.join(stateDir, 'ready.txt');
  const statusPath = path.join(stateDir, 'status.json');
  const commandDir = path.join(stateDir, 'commands');
  const logPath = path.join(stateDir, 'pet.log');

  let child = null;
  let opening = null;
  let disposed = false;
  let warmupTimer = null;
  let autoOutfit = 'deepseek';
  let manualOutfit = '';
  let modelName = '';
  let providerName = '';
  let lastError = '';
  let lastDockRect = null;
  let commandSeq = 0;
  let cachedStatus = null;

  function ensureDir() {
    fs.mkdirSync(stateDir, { recursive: true });
  }

  function effectiveOutfit() {
    return manualOutfit || autoOutfit || 'deepseek';
  }

  function isRunning() {
    return Boolean(child && child.exitCode === null && !child.killed);
  }

  function readControl() {
    if (!isRunning()) return;
    try {
      const data = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
      if (!data || typeof data !== 'object') return;
      if (data.outfit === null || data.outfit === '') manualOutfit = '';
      else if (OUTFIT_SET.has(data.outfit)) manualOutfit = data.outfit;
    } catch {
      // The pet may be between writes; the next status poll will read again.
    }
  }

  function readStatus() {
    try {
      const data = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      if (!data || typeof data !== 'object') return cachedStatus;
      const phase = normalizePhase(data.phase) || cachedStatus?.phase || 'dock';
      cachedStatus = {
        phase,
        visible: Boolean(data.visible),
        originPhase: normalizePhase(data.originPhase) || 'dock',
        pointer: normalizePoint(data.pointer),
        dockRect: normalizeRect(data.dockRect) || lastDockRect,
        activeGestureId: shortText(data.activeGestureId, 80),
        lastCommandSeq: Number.isFinite(Number(data.lastCommandSeq)) ? Number(data.lastCommandSeq) : 0,
        updatedAt: Number.isFinite(Number(data.updatedAt)) ? Number(data.updatedAt) : 0,
      };
      return cachedStatus;
    } catch {
      return cachedStatus;
    }
  }

  function snapshot() {
    const running = isRunning();
    const status = running ? readStatus() : null;
    const phase = running ? (status?.phase || 'dock') : 'dock';
    return {
      ok: true,
      running,
      supported,
      platform: process.platform,
      pid: running ? child.pid : null,
      phase,
      detached: running && phase !== 'dock',
      visible: running && Boolean(status?.visible),
      originPhase: status?.originPhase || 'dock',
      outfit: effectiveOutfit(),
      autoOutfit,
      manualOutfit: manualOutfit || null,
      modelName,
      providerName,
      height,
      dockRect: lastDockRect,
    };
  }

  function writeState() {
    ensureDir();
    const state = {
      autoOutfit,
      outfit: effectiveOutfit(),
      modelName,
      providerName,
      height,
      updatedAt: new Date().toISOString(),
    };
    if (lastDockRect) state.dockRect = lastDockRect;
    writeJsonAtomic(statePath, state);
  }

  function readReady() {
    try {
      return fs.readFileSync(readyPath, 'utf8').trim();
    } catch {
      return '';
    }
  }

  function readLog() {
    try {
      return fs.readFileSync(logPath, 'utf8').slice(-500).trim();
    } catch {
      return '';
    }
  }

  function resetPetFiles() {
    ensureDir();
    manualOutfit = '';
    cachedStatus = null;
    commandSeq = 0;
    for (const file of [controlPath, readyPath, statusPath]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Ignore.
      }
    }
    try {
      fs.rmSync(commandDir, { recursive: true, force: true });
      fs.mkdirSync(commandDir, { recursive: true });
    } catch {
      // The next command write retries directory creation.
    }
    try {
      fs.writeFileSync(logPath, '', 'utf8');
    } catch {
      // Ignore.
    }
  }

  function resolvePowerShell() {
    if (typeof config.petPowerShellPath === 'string' && config.petPowerShellPath.trim() !== '') {
      return config.petPowerShellPath.trim();
    }
    const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(candidate) ? candidate : 'powershell.exe';
  }

  function applySelection(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (typeof payload.outfit === 'string') autoOutfit = normalizeOutfit(payload.outfit);
    if (typeof payload.autoOutfit === 'string') autoOutfit = normalizeOutfit(payload.autoOutfit);
    if (typeof payload.modelName === 'string') modelName = shortText(payload.modelName);
    if (typeof payload.providerName === 'string') providerName = shortText(payload.providerName);
    if (typeof payload.model === 'string' && !payload.modelName) modelName = shortText(payload.model);
    if (typeof payload.provider === 'string' && !payload.providerName) providerName = shortText(payload.provider);
    const dockRect = normalizeRect(payload.dockRect);
    if (dockRect) lastDockRect = dockRect;
  }

  function spawnPet() {
    ensureDir();
    resetPetFiles();
    writeState();
    const args = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-STA',
      '-WindowStyle', 'Hidden',
      '-File', PET_SCRIPT,
      '-StatePath', statePath,
      '-ControlPath', controlPath,
      '-ParentPid', String(process.pid),
      '-ReadyPath', readyPath,
      '-StatusPath', statusPath,
      '-CommandDir', commandDir,
      '-OutfitDir', OUTFIT_DIR,
      '-BaseHeight', String(height),
    ];
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => {});
    let spawned;
    try {
      spawned = spawn(resolvePowerShell(), args, {
        cwd: path.dirname(PET_SCRIPT),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      logStream.end();
      lastError = error instanceof Error ? error.message : String(error);
      return null;
    }
    child = spawned;
    spawned.stderr?.on('data', chunk => {
      logStream.write(chunk);
    });
    spawned.stderr?.on('error', () => {});
    spawned.on('error', error => {
      lastError = error instanceof Error ? error.message : String(error);
      if (child === spawned) child = null;
      cachedStatus = null;
      try { logStream.end(); } catch { /* ignore */ }
    });
    spawned.on('exit', () => {
      if (child === spawned) child = null;
      cachedStatus = null;
      try { logStream.end(); } catch { /* ignore */ }
    });
    return spawned;
  }

  function waitForReady(proc) {
    return new Promise(resolve => {
      const deadline = Date.now() + READY_TIMEOUT_MS;
      const timer = setInterval(() => {
        const ready = readReady();
        if (ready === 'ready') {
          clearInterval(timer);
          resolve({ ok: true });
          return;
        }
        if (ready.startsWith('error:')) {
          clearInterval(timer);
          lastError = ready.slice(6).trim() || '桌宠启动失败';
          try { proc.kill(); } catch { /* ignore */ }
          if (child === proc) child = null;
          cachedStatus = null;
          resolve({ ok: false, code: 'startup', message: lastError });
          return;
        }
        if (proc.exitCode !== null || Date.now() >= deadline) {
          clearInterval(timer);
          const log = readLog();
          lastError = log || (proc.exitCode !== null ? '桌宠进程已退出' : '桌宠启动超时');
          try { proc.kill(); } catch { /* ignore */ }
          if (child === proc) child = null;
          cachedStatus = null;
          resolve({ ok: false, code: 'startup', message: lastError });
        }
      }, 80);
    });
  }

  function unsupportedResult() {
    return {
      ok: false,
      code: enabled ? 'unsupported' : 'disabled',
      message: enabled ? '桌宠目前仅支持 Windows 桌面版' : '桌宠已在插件配置中关闭',
      running: false,
      supported: false,
      platform: process.platform,
      phase: 'dock',
      detached: false,
    };
  }

  async function warm(payload) {
    if (!supported) return unsupportedResult();
    if (disposed) {
      return { ...snapshot(), ok: false, code: 'disposed', message: '桌宠服务已关闭' };
    }
    if (isRunning()) {
      readControl();
      applySelection(payload);
      writeState();
      return snapshot();
    }
    if (opening) return opening;
    opening = (async () => {
      applySelection(payload);
      lastError = '';
      cachedStatus = null;
      const proc = spawnPet();
      if (!proc) {
        return {
          ...snapshot(),
          ok: false,
          code: 'spawn',
          message: lastError || '无法启动桌宠进程',
        };
      }
      const ready = await waitForReady(proc);
      if (!ready.ok) {
        return { ...snapshot(), ...ready };
      }
      return snapshot();
    })();
    try {
      return await opening;
    } finally {
      opening = null;
    }
  }

  function writeCommand(type, payload = {}) {
    ensureDir();
    fs.mkdirSync(commandDir, { recursive: true });
    commandSeq += 1;
    const seq = commandSeq;
    const file = path.join(commandDir, 'cmd-' + String(seq).padStart(8, '0') + '.json');
    writeJsonAtomic(file, { ...payload, seq, type, ts: Date.now() });
    return seq;
  }

  function waitForCommand(seq, acceptPhase, timeoutMs = COMMAND_TIMEOUT_MS) {
    return new Promise(resolve => {
      const deadline = Date.now() + timeoutMs;
      const timer = setInterval(() => {
        if (!isRunning()) {
          clearInterval(timer);
          resolve(null);
          return;
        }
        const status = readStatus();
        if (status && status.lastCommandSeq >= seq && acceptPhase(status.phase)) {
          clearInterval(timer);
          resolve(status);
          return;
        }
        if (Date.now() >= deadline) {
          clearInterval(timer);
          resolve(status && status.lastCommandSeq >= seq ? status : null);
        }
      }, 20);
    });
  }

  async function press(payload) {
    const warmed = await warm(payload);
    if (!warmed || warmed.ok === false) return warmed || unsupportedResult();
    if (!isRunning()) {
      return { ...snapshot(), ok: false, code: 'startup', message: lastError || '桌宠未启动' };
    }
    const current = readStatus();
    if (current && current.phase !== 'dock') return snapshot();
    const pointer = normalizePoint(payload?.pointer);
    const dockRect = normalizeRect(payload?.dockRect) || lastDockRect;
    if (dockRect) lastDockRect = dockRect;
    const seq = writeCommand('press', {
      pointer,
      dockRect,
      gestureId: shortText(payload?.gestureId, 80),
      autoOutfit,
      outfit: effectiveOutfit(),
      modelName,
      providerName,
    });
    const settled = await waitForCommand(seq, phase => phase === 'press' || phase === 'air');
    if (!settled) {
      return { ...snapshot(), ok: false, code: 'timeout', message: '桌宠没有响应拖动' };
    }
    return snapshot();
  }

  async function release(payload) {
    if (!isRunning()) return snapshot();
    const pointer = normalizePoint(payload?.pointer);
    const dockRect = normalizeRect(payload?.dockRect) || lastDockRect;
    if (dockRect) lastDockRect = dockRect;
    const seq = writeCommand('release', {
      pointer,
      dockRect,
      gestureId: shortText(payload?.gestureId, 80),
    });
    const settled = await waitForCommand(seq, phase => phase === 'dock' || phase === 'desktop');
    if (!settled) {
      return { ...snapshot(), ok: false, code: 'timeout', message: '桌宠没有响应松手' };
    }
    return snapshot();
  }

  async function cancel(payload) {
    if (!isRunning()) return snapshot();
    const seq = writeCommand('cancel', {
      pointer: normalizePoint(payload?.pointer),
      gestureId: shortText(payload?.gestureId, 80),
      reason: shortText(payload?.reason, 80),
    });
    const settled = await waitForCommand(seq, phase => phase === 'dock' || phase === 'desktop');
    if (!settled) {
      return { ...snapshot(), ok: false, code: 'timeout', message: '桌宠没有响应取消' };
    }
    return snapshot();
  }

  function sync(payload) {
    readControl();
    applySelection(payload);
    if (isRunning()) writeState();
    return snapshot();
  }

  // Compatibility for the v1.3 client, which posts /pet/open only after the
  // drop. The v1.4 client uses warm + press + release so the hidden window is
  // already following the pointer before release.
  async function openLegacy(payload) {
    const warmed = await warm(payload);
    if (!warmed || warmed.ok === false) return warmed || unsupportedResult();
    if (!isRunning()) {
      return { ...snapshot(), ok: false, code: 'startup', message: lastError || '桌宠未启动' };
    }
    const current = readStatus();
    if (current && current.phase !== 'dock') return snapshot();
    const seqPress = writeCommand('press', {
      pointer: null,
      dockRect: lastDockRect,
      gestureId: 'legacy-open',
      autoOutfit,
      outfit: effectiveOutfit(),
      modelName,
      providerName,
    });
    const pressed = await waitForCommand(seqPress, phase => phase === 'press' || phase === 'air');
    if (!pressed) {
      return { ...snapshot(), ok: false, code: 'timeout', message: '桌宠没有响应' };
    }
    const seqRelease = writeCommand('release', {
      pointer: null,
      gestureId: 'legacy-open',
      dockRect: lastDockRect,
    });
    const settled = await waitForCommand(seqRelease, phase => phase === 'dock' || phase === 'desktop');
    if (!settled) {
      return { ...snapshot(), ok: false, code: 'timeout', message: '桌宠没有响应' };
    }
    return snapshot();
  }

  async function close() {
    const proc = child;
    child = null;
    cachedStatus = null;
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch {
        // Ignore already-exited processes.
      }
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (proc.exitCode === null) {
        try {
          const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.unref();
        } catch {
          // Ignore.
        }
      }
    }
    manualOutfit = '';
    commandSeq = 0;
    for (const file of [controlPath, readyPath, statusPath]) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    try { fs.rmSync(commandDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return snapshot();
  }

  function status() {
    readControl();
    return snapshot();
  }

  function outfitAsset(name, variant = 'bust') {
    const normalized = normalizeOutfit(name);
    const dir = variant === 'full' ? OUTFIT_DIR : BUST_DIR;
    const file = path.join(dir, normalized + '.png');
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) return null;
      return file;
    } catch {
      return null;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
    const proc = child;
    child = null;
    cachedStatus = null;
    if (proc && proc.exitCode === null) {
      try {
        proc.kill();
      } catch {
        // Ignore.
      }
    }
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }

  ctx.effect(() => () => dispose());

  if (supported && !disposed && process.env.DSH_PROFILE === 'desktop') {
    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      if (disposed || isRunning() || opening) return;
      void warm({ outfit: autoOutfit }).catch(() => {});
    }, 120);
    if (typeof warmupTimer.unref === 'function') warmupTimer.unref();
  }

  return {
    supported,
    enabled,
    status,
    warm,
    open: openLegacy,
    press,
    release,
    cancel,
    sync,
    close,
    dispose,
    outfitAsset,
    normalizeOutfit,
  };
}

export { OUTFITS, normalizeOutfit };
