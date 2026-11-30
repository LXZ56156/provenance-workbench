/**
 * Narrow PikPak write transport for cloud-download tasks.
 *
 * Allowed commands only:
 *   mkdir <name> [-p <parent>] -F json
 *   task add <magnet> -p <folder> -F json
 *   task get <taskID> -F json
 *   rename <fileID> <name> -F json
 *
 * Raw CLI output stays in memory; signed URLs and tokens are never persisted.
 */
import { execFile } from 'node:child_process';
import { readCli, cliPath } from './pikpak-cli.mjs';
import { validMagnet } from './magnet-search.mjs';

const SAFE_CODES = new Set([
  'TIMEOUT', 'CLI_FAILED', 'INVALID_JSON', 'ACCESS_DENIED', 'UNAUTHENTICATED',
  'UNAUTHORIZED', 'TOKEN_EXPIRED', 'NETWORK_ERROR', 'REQUEST_FAILED',
  'FILE_NOT_FOUND', 'INVALID_ARGUMENT', 'QUOTA_EXCEEDED', 'TASK_NOT_FOUND',
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function identifier(value, empty = false) {
  if (empty && value === '') return '';
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw fail('INVALID_IDENTIFIER');
  return value;
}

function filename(value) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f<>:"/\\|?*]/.test(value) || /[. ]$/.test(value)) {
    throw fail('INVALID_NAME');
  }
  return value;
}

function magnet(value) {
  if (!validMagnet(value)) throw fail('INVALID_MAGNET');
  return value;
}

function validateWrite(args) {
  if (!Array.isArray(args) || args.length < 4) throw fail('UNSUPPORTED_WRITE_COMMAND');
  if (args[0] === 'mkdir') {
    if (args.length === 4 && args[2] === '-F' && args[3] === 'json') return [filename(args[1])];
    if (args.length === 6 && args[2] === '-p' && args[4] === '-F' && args[5] === 'json') {
      return [filename(args[1]), identifier(args[3], true)];
    }
    throw fail('UNSUPPORTED_WRITE_COMMAND');
  }
  if (args[0] === 'task' && args[1] === 'add') {
    if (args.length !== 7 || args[3] !== '-p' || args[5] !== '-F' || args[6] !== 'json') throw fail('UNSUPPORTED_WRITE_COMMAND');
    return [magnet(args[2]), identifier(args[4])];
  }
  if (args[0] === 'task' && args[1] === 'get') {
    if (args.length !== 5 || args[3] !== '-F' || args[4] !== 'json') throw fail('UNSUPPORTED_WRITE_COMMAND');
    return [identifier(args[2])];
  }
  if (args[0] === 'rename') {
    if (args.length !== 5 || args[3] !== '-F' || args[4] !== 'json') throw fail('UNSUPPORTED_WRITE_COMMAND');
    return [identifier(args[1]), filename(args[2])];
  }
  if (args[0] === 'mv') {
    if (args.length < 5 || args[args.length - 2] !== '-F' || args[args.length - 1] !== 'json') {
      throw fail('UNSUPPORTED_WRITE_COMMAND');
    }
    const target = identifier(args[args.length - 3], true);
    const ids = args.slice(1, args.length - 3);
    if (!ids.length || ids.length > 200) throw fail('UNSUPPORTED_WRITE_COMMAND');
    for (const id of ids) identifier(id);
    return [...ids, target];
  }
  if (args[0] === 'rm') {
    if (args.length < 4 || args[args.length - 2] !== '-F' || args[args.length - 1] !== 'json') {
      throw fail('UNSUPPORTED_WRITE_COMMAND');
    }
    const ids = args.slice(1, args.length - 2);
    if (!ids.length || ids.length > 200) throw fail('UNSUPPORTED_WRITE_COMMAND');
    for (const id of ids) identifier(id);
    return ids;
  }
  throw fail('UNSUPPORTED_WRITE_COMMAND');
}

export function writeDownloadCli(args, { executable = cliPath, timeout = 60000 } = {}) {
  validateWrite(args);
  return new Promise((resolve, reject) => {
    execFile(executable, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, PIKPAK_NO_LOG: '1', PIKPAK_NO_UPDATE_NOTIFIER: '1' },
    }, (error, stdout, stderr) => {
      if (error) {
        let code = error.killed ? 'TIMEOUT' : 'CLI_FAILED';
        try {
          const candidate = JSON.parse(stderr).error?.code;
          if (SAFE_CODES.has(candidate)) code = candidate;
        } catch { /* keep generic code */ }
        reject(fail(code));
        return;
      }
      if (!stdout.trim()) { resolve(null); return; }
      try { resolve(JSON.parse(stdout)); }
      catch { resolve(null); }
    });
  });
}

export function createDownloadsBackend({ cliRead = readCli, cliWrite = writeDownloadCli } = {}) {
  return {
    list: (parent = '', token = '') => cliRead([
      'ls', '--raw', '-F', 'json', '-l', '500',
      ...(parent ? ['-p', parent] : []),
      ...(token ? ['-t', token] : []),
    ]),
    getRaw: id => cliRead(['get', identifier(id), '--raw', '-F', 'json']),
    mkdir: (name, parent = '') => cliWrite(['mkdir', filename(name), ...(parent ? ['-p', identifier(parent)] : []), '-F', 'json']),
    taskAdd: (magnetLink, parent) => cliWrite(['task', 'add', magnet(magnetLink), '-p', identifier(parent), '-F', 'json']),
    taskGet: taskId => cliWrite(['task', 'get', identifier(taskId), '-F', 'json']),
    rename: (fileId, name) => cliWrite(['rename', identifier(fileId), filename(name), '-F', 'json']),
    move: (fileId, parentId) => cliWrite(['mv', identifier(fileId), identifier(parentId, true), '-F', 'json']),
    moveMany: (fileIds, parentId) => cliWrite([
      'mv', ...fileIds.map(id => identifier(id)), identifier(parentId, true), '-F', 'json',
    ]),
    remove: fileId => cliWrite(['rm', identifier(fileId), '-F', 'json']),
    removeMany: fileIds => cliWrite(['rm', ...fileIds.map(id => identifier(id)), '-F', 'json']),
  };
}

/** Find or create the cloud-add destination folder under the drive root. */
export async function ensureDownloadFolder({ backend, name, rootId = '' }) {
  const pages = [];
  let token = '';
  const seenTokens = new Set();
  do {
    const result = await backend.list(rootId, token);
    if (!result || !Array.isArray(result.files)) throw fail('INVALID_LIST_RESPONSE');
    pages.push(...result.files);
    token = result.next_page_token || '';
    if (typeof token !== 'string' || (token && seenTokens.has(token))) throw fail('PAGINATION_INVALID');
    if (token) seenTokens.add(token);
  } while (token);
  const existing = pages.find(item => item.name === name);
  if (existing) {
    if (existing.type === 'folder' || existing.kind === 'drive#folder' || existing.mime_type === 'folder') return existing.id;
    if (!existing.type) return existing.id;
    throw fail('TARGET_NAME_TAKEN');
  }
  const created = await backend.mkdir(name, rootId);
  const id = created?.id || created?.file?.id;
  if (id) return identifier(id);
  const refreshed = await backend.list(rootId, '');
  const found = (refreshed?.files || []).find(item => item.name === name);
  if (!found) throw fail('FOLDER_CREATE_UNCONFIRMED');
  return identifier(found.id);
}
