import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const PROFILE_PRESETS = {
  low: {
    name: 'low',
    label: '极低占用 (Low)',
    description: '游戏、剪辑或高负载前台时使用，最大限度让出 GPU/CPU',
    max_threads: 2,
    vlm_threads: 2,
    cuda_mem_fraction: 0.50,
    dense_ngl: 10,
    concurrency: 1,
    vlm_cooldown_ms: 500,
    phase_a_sleep_ms: 800,
    segment_sleep_ms: 60,
    prio: -1,
  },
  desktop: {
    name: 'desktop',
    label: '桌面友好 (Desktop)',
    description: '日常办公、看网页与视频不卡顿的默认均衡档位',
    max_threads: 3,
    vlm_threads: 2,
    cuda_mem_fraction: 0.55,
    dense_ngl: 14,
    concurrency: 2,
    vlm_cooldown_ms: 350,
    phase_a_sleep_ms: 600,
    segment_sleep_ms: 30,
    prio: -1,
  },
  idle: {
    name: 'idle',
    label: '闲置全速 (Idle)',
    description: '离开电脑或夜间挂机时跑满硬件加速完成队列',
    max_threads: 6,
    vlm_threads: 4,
    cuda_mem_fraction: 0.90,
    dense_ngl: 99,
    concurrency: 3,
    vlm_cooldown_ms: 0,
    phase_a_sleep_ms: 0,
    segment_sleep_ms: 0,
    prio: -1,
  },
  v14_desktop_safe: {
    name: 'v14_desktop_safe',
    label: 'V14 桌面安全 (4B · ≤5.8GB)',
    description: '你在用桌面时：锁定 Qwen3-VL-4B Q8_0（全机 ≤5.6 GB VRAM），留足 2.2+ GB 桌面余量',
    max_threads: 4,
    vlm_threads: 3,
    cuda_mem_fraction: 0.70,
    dense_ngl: 99,
    concurrency: 1,
    vlm_cooldown_ms: 150,
    phase_a_sleep_ms: 200,
    segment_sleep_ms: 20,
    prio: -1,
  },
  v14_idle_max: {
    name: 'v14_idle_max',
    label: 'V14 闲置满载 (35B-Heretic)',
    description: '离开电脑/挂机时：放开显存满载运行 35B-A3B-Heretic Q4_K_M 满血终审，以时间换极限精度',
    max_threads: 6,
    vlm_threads: 6,
    cuda_mem_fraction: 0.92,
    dense_ngl: 99,
    concurrency: 1,
    vlm_cooldown_ms: 0,
    phase_a_sleep_ms: 0,
    segment_sleep_ms: 0,
    prio: -1,
  },
};

export function runtimeProfilePath(root = ROOT) {
  return path.join(root, 'state', 'runtime-profile.json');
}

export function normalizeProfileName(name) {
  const key = String(name || 'desktop').trim().toLowerCase();
  return PROFILE_PRESETS[key] ? key : 'desktop';
}

export function readRuntimeProfile(root = ROOT) {
  const file = runtimeProfilePath(root);
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  const profileName = normalizeProfileName(raw?.profile);
  const preset = PROFILE_PRESETS[profileName];
  const overrides = raw?.overrides && typeof raw.overrides === 'object' ? raw.overrides : {};
  const effective = { ...preset };
  for (const key of [
    'max_threads', 'vlm_threads', 'cuda_mem_fraction', 'dense_ngl',
    'concurrency', 'vlm_cooldown_ms', 'phase_a_sleep_ms', 'segment_sleep_ms', 'prio',
  ]) {
    if (overrides[key] !== undefined && overrides[key] !== null && Number.isFinite(Number(overrides[key]))) {
      effective[key] = Number(overrides[key]);
    }
  }
  return {
    schema_version: 1,
    profile: profileName,
    updated_at_utc: raw?.updated_at_utc || null,
    overrides,
    effective,
  };
}

export function writeRuntimeProfile(root = ROOT, { profile = 'desktop', overrides = {} } = {}) {
  const profileName = normalizeProfileName(profile);
  const file = runtimeProfilePath(root);
  const cleanOverrides = {};
  if (overrides && typeof overrides === 'object') {
    for (const key of [
      'max_threads', 'vlm_threads', 'cuda_mem_fraction', 'dense_ngl',
      'concurrency', 'vlm_cooldown_ms', 'phase_a_sleep_ms', 'segment_sleep_ms', 'prio',
    ]) {
      if (overrides[key] !== undefined && overrides[key] !== null && Number.isFinite(Number(overrides[key]))) {
        cleanOverrides[key] = Number(overrides[key]);
      }
    }
  }
  const payload = {
    schema_version: 1,
    profile: profileName,
    updated_at_utc: new Date().toISOString(),
    overrides: cleanOverrides,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 1)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
  return readRuntimeProfile(root);
}

export function applyProfileToEnv(profileObj, baseEnv = process.env) {
  const eff = profileObj?.effective || PROFILE_PRESETS.desktop;
  return {
    ...baseEnv,
    PIKPAK_RUNTIME_PROFILE: String(profileObj?.profile || eff.name || 'desktop'),
    PIKPAK_MAX_THREADS: String(eff.max_threads),
    LOCAL_VLM_THREADS: String(eff.vlm_threads),
    PIKPAK_CUDA_MEM_FRACTION: String(eff.cuda_mem_fraction),
    LOCAL_VLM_DENSE_NGL: String(eff.dense_ngl),
    LOCAL_VLM_COOLDOWN_MS: String(eff.vlm_cooldown_ms),
    LOCAL_VLM_PRIO: String(eff.prio),
  };
}
