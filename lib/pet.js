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
const MAX_ASSET_BYTES = 4 * 1024 * 1024;

function normalizeOutfit(value) {
  return typeof value === 'string' && OUTFIT_SET.has(value) ? value : 'deepseek';
}

function shortText(value, max = 120) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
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
 * files. The Electron Web UI cannot create always-on-top native windows, so a
 * small WPF process shows the transparent pet and polls the JSON state it
 * writes here. Parent-PID checks let the pet disappear with the Host even when
 * a plugin teardown is interrupted.
 */
export function createPetService(ctx, config = {}) {
  const enabled = config.petEnabled !== false;
  const supported = process.platform === 'win32' && enabled;
  const height = Number.isFinite(Number(config.petHeight))
    ? Math.min(560, Math.max(100, Number(config.petHeight)))
    : 150;
  const stateDir = path.join(os.tmpdir(), 'openkodo-cockpit-pet-' + process.pid);
  const statePath = path.join(stateDir, 'state.json');
  const controlPath = path.join(stateDir, 'control.json');
  const readyPath = path.join(stateDir, 'ready.txt');
  const logPath = path.join(stateDir, 'pet.log');

  let child = null;
  let opening = null;
  let disposed = false;
  let autoOutfit = 'deepseek';
  let manualOutfit = '';
  let modelName = '';
  let providerName = '';
  let lastError = '';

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

  function snapshot() {
    return {
      ok: true,
      running: isRunning(),
      supported,
      platform: process.platform,
      pid: isRunning() ? child.pid : null,
      outfit: effectiveOutfit(),
      autoOutfit,
      manualOutfit: manualOutfit || null,
      modelName,
      providerName,
      height,
    };
  }

  function writeState() {
    ensureDir();
    writeJsonAtomic(statePath, {
      autoOutfit,
      outfit: effectiveOutfit(),
      modelName,
      providerName,
      height,
      updatedAt: new Date().toISOString(),
    });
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
    for (const file of [controlPath, readyPath]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Ignore.
      }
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
      try { logStream.end(); } catch { /* ignore */ }
    });
    spawned.on('exit', () => {
      if (child === spawned) child = null;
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
          resolve({ ok: false, code: 'startup', message: lastError });
          return;
        }
        if (proc.exitCode !== null || Date.now() >= deadline) {
          clearInterval(timer);
          const log = readLog();
          lastError = log || (proc.exitCode !== null ? '桌宠进程已退出' : '桌宠启动超时');
          try { proc.kill(); } catch { /* ignore */ }
          if (child === proc) child = null;
          resolve({ ok: false, code: 'startup', message: lastError });
        }
      }, 100);
    });
  }

  async function start(payload) {
    if (!supported) {
      return {
        ok: false,
        code: 'unsupported',
        message: enabled ? '桌宠目前仅支持 Windows 桌面版' : '桌宠已在插件配置中关闭',
      };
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
      const proc = spawnPet();
      if (!proc) {
        return { ok: false, code: 'spawn', message: lastError || '无法启动桌宠进程' };
      }
      const ready = await waitForReady(proc);
      if (!ready.ok) return ready;
      return snapshot();
    })();
    try {
      return await opening;
    } finally {
      opening = null;
    }
  }

  function sync(payload) {
    readControl();
    applySelection(payload);
    if (isRunning()) writeState();
    return snapshot();
  }

  async function close() {
    const proc = child;
    child = null;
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
    for (const file of [controlPath, readyPath]) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    return snapshot();
  }

  function status() {
    readControl();
    if (isRunning()) {
      // Keep the state's effective outfit aligned with a menu selection even
      // when the page has not sent another sync yet.
      writeState();
    }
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
    const proc = child;
    child = null;
    if (proc && proc.exitCode === null) {
      try { proc.kill(); } catch { /* ignore */ }
    }
    try {
      for (const file of [statePath, controlPath, readyPath, logPath]) fs.rmSync(file, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
  }

  ctx.effect(() => () => dispose());

  return {
    supported,
    enabled,
    status,
    open: start,
    sync,
    close,
    dispose,
    outfitAsset,
    normalizeOutfit,
  };
}

export { OUTFITS, normalizeOutfit };
