// 项目运行期缓存/临时目录统一指到 D/E 盘。
// 作为副作用模块在入口脚本的最前面 import，保证 spawn 出的 Python 子进程继承。
import fs from 'node:fs';

const CACHE_ROOT = process.env.PIKPAK_CACHE_ROOT || 'D:\\Relocated\\LIZIXUAN\\Caches';
const TEMP_ROOT = process.env.PIKPAK_TEMP_ROOT || 'E:\\Relocated\\LIZIXUAN\\Temp';

const targets = {
  HF_HOME: `${CACHE_ROOT}\\huggingface`,
  HUGGINGFACE_HUB_CACHE: `${CACHE_ROOT}\\huggingface\\hub`,
  TRANSFORMERS_CACHE: `${CACHE_ROOT}\\huggingface\\hub`,
  HF_DATASETS_CACHE: `${CACHE_ROOT}\\huggingface\\datasets`,
  TORCH_HOME: `${CACHE_ROOT}\\torch`,
  XDG_CACHE_HOME: CACHE_ROOT,
  CUDA_CACHE_PATH: `${CACHE_ROOT}\\cuda`,
  PIP_CACHE_DIR: `${CACHE_ROOT}\\pip`,
  TMP: TEMP_ROOT,
  TEMP: TEMP_ROOT,
  TMPDIR: TEMP_ROOT,
};

for (const [key, value] of Object.entries(targets)) {
  fs.mkdirSync(value, { recursive: true });
  if (key === 'TMP' || key === 'TEMP' || key === 'TMPDIR') {
    process.env[key] = value;
  } else if (!process.env[key]) {
    process.env[key] = value;
  }
}
